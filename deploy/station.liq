settings.log.file := false
settings.log.stdout := true
# Decode browser microphone and stereo line-in PCM directly from their streaming WAV headers.
settings.decoder.mime_types.wav := list.append(settings.decoder.mime_types.wav(), ["audio/x-l8nite-talk", "audio/x-l8nite-line-in"])
settings.harbor.bind_addrs := ["127.0.0.1"]
settings.server.socket := true
settings.server.socket.path := "/run/l8nite-tx/control.sock"
settings.server.socket.permissions := 0o660

credentials = environment.get("CREDENTIALS_DIRECTORY")
icecast_password = string.trim(file.contents("#{credentials}/icecast-source"))
microphone_password = string.trim(file.contents("#{credentials}/microphone"))
studio_password = string.trim(file.contents("#{credentials}/studio"))

off_air = "/var/lib/l8nite-tx/state/off-air"
enabled = ref(not file.exists(off_air))
publishing = ref(false)
handover_at = ref(0.)

library = "/var/lib/l8nite-tx/music"
music = playlist(id="music", mode="randomize", library)

def library_entries() =
  file.ls(absolute=true, recursive=true, sorted=true, library)
end

known_entries = ref(library_entries())

def reload_library(entries) =
  music.reload(empty_queue=true)
  known_entries := entries
end

def check_library() =
  entries = library_entries()
  if entries != known_entries() then
    reload_library(entries)
  end
end

thread.run(delay=15., every=15., check_library)

active_playlist = "/var/lib/l8nite-tx/playlists/active.json"
shuffled = {id="", revision="", repeat=true, tracks=([] : [string])}

def read_playlist_file(path) =
  let json.parse (selected : {id : string, revision : string, repeat : bool, tracks : [string]}) = file.contents(path)
  selected
end

def read_playlist() =
  if file.exists(active_playlist) then
    read_playlist_file(active_playlist)
  else
    shuffled
  end
end

selection = ref(try read_playlist() catch _ do
  log("Could not load the selected playlist, using the shuffled library.")
  shuffled
end)

remaining = ref(selection().tracks)
pending_repeat = ref(-1)
updating_playlist = ref(false)
prefetch = ref((null() : request?))
handover_waiting = ref(false)

def track_exists(path) = file.exists(path) and not file.is_directory(path) end

def next_ordered_track() =
  selected = selection()
  if updating_playlist() or selected.id == "" then
    null()
  else
    paths = list.filter(track_exists, remaining())
    wrapping = list.is_empty(paths) and selected.repeat
    paths = if wrapping then list.filter(track_exists, selected.tracks) else paths end
    # Scanning files can overlap a playlist or repeat change.
    latest = selection()
    if updating_playlist() or selected.id != latest.id or selected.revision != latest.revision or
       selected.repeat != latest.repeat or list.is_empty(paths) then
      null()
    else
      let [first, ...rest] = paths
      track = request.create(first)
      prefetch := null(track)
      remaining := rest
      if wrapping then pending_repeat := request.id(track) end
      null(track)
    end
  end
end

ordered = request.dynamic(id="ordered_playlist", prefetch=1, next_ordered_track)

def is_current(rid) =
  current = ordered.current()
  null.defined(current) and request.id(null.get(current)) == rid
end

def ordered_track_started(_) =
  if is_current(pending_repeat()) then pending_repeat := -1 end
end

# Clear the pending repeat at the track boundary, while current() still identifies this request.
%ifversion >= 2.4
ordered.on_track(synchronous=true, ordered_track_started)
%else
ordered.on_track(ordered_track_started)
%endif

# request.dynamic resolves one request outside its queue. On the control
# thread, let it finish before replacing the queue or cancelling a repeat.
def fetching() =
  pending = prefetch()
  if null.defined(pending) then
    track = null.get(pending)
    rid = request.id(track)
    status = request.status(track)
    status != "destroyed" and status != "failed" and not is_current(rid) and
      not list.exists(fun (item) -> request.id(item) == rid, ordered.queue())
  else false end
end

def replace_ordered_queue(tracks) =
  # 2.4 releases the removed entries itself. 2.2 leaves them to the caller.
  %ifversion >= 2.4
  ordered.set_queue(tracks)
  %else
  queued = ordered.queue()
  ordered.set_queue(tracks)
  list.iter(fun (item) -> if not is_current(request.id(item)) then request.destroy(item) end, queued)
  %endif
  prefetch := null()
end

# Prepare the first playable request without disturbing playback. Its owner
# either transfers it to the ordered source or destroys it on rejection.
def rec prepare_ordered(paths, until_at) =
  if list.is_empty(paths) or time() >= until_at then ([], [])
  else
    let [first, ...rest] = paths
    if not track_exists(first) then prepare_ordered(rest, until_at)
    else
      probe = request.create(first)
      ready = try
        budget = until_at - time()
        budget > 0. and request.resolve(content_type=ordered, timeout=budget, probe)
      catch _ do false end
      if ready and time() < until_at then ([probe], rest)
      else
        request.destroy(probe)
        prepare_ordered(rest, until_at)
      end
    end
  end
end

live_tags = ref([])
live = input.harbor("studio", port=8005, user="source", password=studio_password, buffer=3.,
                    on_disconnect=fun () -> live_tags := [])
# Keep the harbor handle before 2.2's metadata wrapper hides its connection.
studio_input = live
%ifversion < 2.4
live = insert_metadata(live)
%endif
def remember_live_tags(tags) =
  if tags != live_tags() then
    live_tags := tags
    # Harbor title updates need a programme track mark even on one DJ connection.
    live.insert_metadata(new_track=true, tags)
  end
end
%ifversion >= 2.4
live.on_metadata(synchronous=true, remember_live_tags)
%else
live.on_metadata(remember_live_tags)
%endif
rotation = switch(track_sensitive=false, [({selection().id != ""}, ordered), ({selection().id == ""}, music)])
radio = fallback(track_sensitive=false, [live, rotation])
# Keep the programme at unity between announcements and leave headroom during speech.
microphone = input.harbor("talk", port=8005, user="microphone", password=microphone_password,
                          buffer=0.25, max=1.5, timeout=3., replay_metadata=false)
music_weight = fun () -> if microphone.is_ready() then 0.25 else 1.0 end
mix = add(normalize=false, weights=[music_weight, {0.75}], [radio, microphone])
level_file = "/var/lib/l8nite-tx/state/master-level"
def read_level() =
  if file.exists(level_file) then
    max(0, min(100, int_of_string(default=100, string.trim(file.contents(level_file)))))
  else
    100
  end
end
master_level = ref(read_level())
def transmitter_level(arg) =
  value = string.trim(arg)
  if value == "" then
    "#{master_level()}"
  else
    level = int_of_string(default=-1, value)
    if level < 0 or level > 100 then
      "invalid"
    else
      try
        file.write(data="#{level}", level_file ^ ".tmp")
        file.move(force=true, level_file ^ ".tmp", level_file)
        master_level := level
        "ok"
      catch _ do
        "unavailable"
      end
    end
  end
end
bus = amplify(id="programme_master", override=null(), {float_of_int(master_level()) / 100.}, mix)
# A queue replacement can leave the audio bus briefly unready. Preserve the
# existing Icecast connection for that gap, giving programme audio priority.
def bridging_handover() =
  age = time() - handover_at()
  enabled() and publishing() and age >= 0. and age < 0.5
end
program = switch(track_sensitive=false, [
  ({enabled()}, bus),
  (bridging_handover, blank())
])
broadcast_started_at = ref((null() : float?))

def remember_broadcast_start() =
  if enabled() and not null.defined(broadcast_started_at()) then
    broadcast_started_at := null(time())
  end
end

# strip track marks once so elapsed() counts every stereo sample frame passed
# to the continuous Ogg FLAC encoder, including across skips and DJ handovers.
let {track_marks=_, metadata=_, ...programme_audio} = source.tracks(program)
studio_mix = source(id="studio_mix", programme_audio)
transport = source(id="studio_transport", {audio=source.tracks(studio_mix).audio})

def current_automatic_source() =
  if selection().id == "" then music else ordered end
end

def sample_count(seconds) = int_of_float(seconds * 44100. + 0.5) end

def track_tag(name, tags) =
  value = string.trim(list.assoc(default="", name, tags))
  if value == "" then null() else null(value) end
end

encoder_zero = ref(0)
encoder_session = ref(0.)
cues = ref([])
last_closed_journal = ref([])
pending_cue = ref((null() : [(string * string)]?))

def cue_changed(tags) = pending_cue := null(tags) end
# Live title updates receive a fresh mark on the next frame. Do not assign
# their initial, unmarked metadata to the start of the preceding DJ song.
def cue_metadata(tags) = if not live.is_ready() then cue_changed(tags) end end

# The source has split the frame at its track mark. Its elapsed() is the
# exact number of samples *after* the mark, even for a mid-frame transition.
# Observe both counters downstream, after the mix has pulled this same frame.
def capture_cue() =
  # A skip behind a DJ takes effect only when rotation is pulled again.
  if handover_waiting() then
    handover_at := time()
    if not live.is_ready() then handover_waiting := false end
  end
  tags = pending_cue()
  if null.defined(tags) then
    pending_cue := null()
    tags = null.get(tags)
    studio = live.is_ready()
    current = if studio then live else current_automatic_source() end
    length = current.duration()
    mark = sample_count(studio_mix.elapsed()) - sample_count(radio.elapsed())
    # At DJ hand-back the previous song's tail and a new track can share
    # one frame. If the switch merged their marks, recover the second one
    # from the request and the number of samples it contributed to the frame.
    let (tags, mark) =
      if not studio and list.is_empty(tags) and list.exists(fun (cue) -> cue.studio, list.prefix(1, cues())) then
        track = current_automatic_source().current()
        played = sample_count(current.elapsed())
        size = sample_count(frame.duration())
        if null.defined(track) and played > 0 and played < size then
          (request.metadata(null.get(track)), mark + size - played)
        else (tags, mark) end
      else (tags, mark) end
    entry = {sample=mark, studio=studio,
             title=track_tag("title", tags), artist=track_tag("artist", tags),
             path=if studio then null() else track_tag("filename", tags) end,
             duration=if length > 0. and length < infinity then null(length) else null() end}
    previous = list.filter(fun (cue) -> cue.sample != entry.sample, cues())
    cues := [entry, ...list.prefix(63, previous)]
  end
end

%ifversion >= 2.4
radio.on_track(synchronous=true, cue_changed)
radio.on_metadata(synchronous=true, cue_metadata)
transport.on_frame(synchronous=true, capture_cue)
%else
radio.on_track(cue_changed)
radio.on_metadata(cue_metadata)
transport = source.on_frame(transport, capture_cue)
%endif

def output_connected() =
  # Icecast opens on the first send. Its FLAC encoder starts on the next
  # input frame, so the end of the initiating frame is packet sample zero.
  encoder_zero := sample_count(studio_mix.elapsed())
  # Keep only the in-progress song, including its true pre-zero start.
  # The closed session already owns the complete previous journal.
  cues := list.filter(fun (cue) -> cue.sample <= encoder_zero(), list.prefix(1, cues()))
  encoder_session := time()
  publishing := true
  remember_broadcast_start()
end

def output_disconnected() =
  if publishing() then
    last_closed_journal := [{session=encoder_session(), zero=encoder_zero(), cues=cues(), closedAt=null(time())}]
  end
  publishing := false
end

def broadcast_cues(arg) =
  if string.trim(arg) == "history" then
    current = if publishing() then
      [{session=encoder_session(), zero=encoder_zero(), cues=cues(), closedAt=null()}]
    else
      []
    end
    json.stringify(list.append(last_closed_journal(), current))
  elsif publishing() then
    json.stringify({session=encoder_session(), zero=encoder_zero(), cues=cues()})
  else
    "null"
  end
end

output.icecast(
  %ffmpeg(format="ogg", %audio(codec="flac", channels=2, samplerate=44100)),
  format="application/ogg",
  send_icy_metadata=false,
  host="127.0.0.1",
  port=8018,
  password=icecast_password,
  mount="/studio.ogg",
  name="L8Nite TX",
  public=false,
  fallible=true,
  on_connect=output_connected,
  on_disconnect=output_disconnected,
  transport
)

# A talk-over does not replace rotation. A connected source is also live
# to the operator before it has buffered enough samples to be ready.
def transmitter_inputs(_) =
  if null.defined(microphone.connected_client()) or microphone.is_ready() then
    "microphone"
  elsif null.defined(studio_input.connected_client()) or live.is_ready() then
    "studio"
  else
    "idle"
  end
end

def transmitter_status(_) =
  if not enabled() then
    "stopped"
  elsif live.is_ready() then
    "studio"
  elsif current_automatic_source().is_ready() then
    "rotation"
  else
    "waiting"
  end
end

# Stage the persisted start first. The last deadline check is the commit
# point, before touching the playing request, selection or enabled flag.
def enable_when(allowed, commit) =
  stopped = file.exists(off_air)
  was_enabled = enabled()
  def restore() = if stopped and not file.exists(off_air) then file.touch(off_air) end end
  if not allowed() then "expired"
  else
    try
      if stopped then file.remove(off_air) end
      if file.exists(off_air) then "invalid"
      elsif not allowed() then
        restore()
        "expired"
      else
        commit()
        enabled := true
        if publishing() then remember_broadcast_start() end
        "ok"
      end
    catch err do
      enabled := was_enabled
      restore()
      error.raise(err)
    end
  end
end

def transmitter_start(_) =
  enable_when(fun () -> true, fun () -> ())
end

def transmitter_stop(_) =
  file.touch(off_air)
  enabled := false
  handover_waiting := false
  handover_at := 0.
  broadcast_started_at := null()
  "ok"
end

def transmitter_uptime(_) =
  if enabled() then json.stringify(broadcast_started_at()) else "null" end
end

def rotation_skip(_) =
  current = current_automatic_source()
  if enabled() and not live.is_ready() and current.is_ready() then
    current.skip()
    "ok"
  else
    "unavailable"
  end
end

def rotation_reload(_) =
  reload_library(library_entries())
  "ok"
end

def sync_library(_) =
  check_library()
  "ok"
end

def apply_playlist(~start=false, ~allowed=fun () -> true, selected) =
  previous = selection()
  changing = selected.id != previous.id or selected.revision != previous.revision
  replacing = changing and selected.id != ""
  until_at = time() + 1.
  let (prepared, rest) = if replacing then prepare_ordered(selected.tracks, until_at) else ([], []) end
  if replacing and list.is_empty(prepared) then "invalid"
  elsif updating_playlist() then
    list.iter(request.destroy, prepared)
    "unconfirmed"
  else
    transferred = ref(false)
    def commit() =
      if changing then
        # Fill the queue before asking the source to retire its current track.
        replace_ordered_queue(prepared)
        transferred := true
        if enabled() and publishing() then
          handover_waiting := live.is_ready()
          handover_at := time()
        end
        if null.defined(ordered.current()) and
           not list.exists(fun (item) -> is_current(request.id(item)), prepared) then ordered.skip() end
        remaining := rest
        pending_repeat := -1
      elsif previous.repeat and not selected.repeat and pending_repeat() >= 0 then
        # Once the new cycle is playing, finish it. Otherwise cancel only its prefetch.
        rid = pending_repeat()
        if rid >= 0 and not is_current(rid) then
          replace_ordered_queue([])
          if not is_current(rid) then remaining := [] end
        end
        pending_repeat := -1
      end
      # Keep the old selection readable until all fallible queue operations finish.
      selection := selected
    end
    updating_playlist := true
    reply = try
      while fetching() and time() < until_at and allowed() do thread.pause(0.005) end
      if not allowed() then "expired"
      elsif fetching() then "unconfirmed"
      elsif start then enable_when(allowed, commit)
      else
        commit()
        "ok"
      end
    catch _ do "unconfirmed" end
    updating_playlist := false
    if not transferred() then list.iter(request.destroy, prepared) end
    reply
  end
end

def playlist_reload(_) =
  try apply_playlist(read_playlist()) catch _ do "invalid" end
end

# An operator switch or repeat change is a candidate until acknowledged.
# A delayed command must never pick up a newer candidate from this path.
def manual_selection(args) =
  try
    let json.parse (ticket : {id : string, revision : string, repeat : bool}) = args
    candidate = read_playlist_file("/var/lib/l8nite-tx/playlists/scheduled.json")
    if candidate.id != ticket.id or candidate.revision != ticket.revision or
       candidate.repeat != ticket.repeat then "invalid"
    else apply_playlist(candidate) end
  catch _ do "unconfirmed" end
end

def scheduled_start(args) =
  try
    let json.parse (ticket : {revision : string, deadline : float}) = args
    def in_window() =
      at = time()
      at >= ticket.deadline - 60. and at < ticket.deadline
    end
    if not in_window() then "expired"
    else
      candidate = read_playlist_file("/var/lib/l8nite-tx/playlists/scheduled.json")
      if candidate.id == "" or candidate.revision != ticket.revision or
         not string.match(pattern="^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$", ticket.revision) then "invalid"
      else apply_playlist(start=true, allowed=in_window, candidate) end
    end
  catch _ do "unconfirmed" end
end

def playlist_selection(_) =
  selected = selection()
  json.stringify({id=selected.id, revision=selected.revision, repeat=selected.repeat})
end

empty_track_identity = {path=(null() : string?), title=(null() : string?), artist=(null() : string?)}

def current_track_identity(automatic, expected) =
  # Only expose a stable current request from the source that supplied the timing.
  if null.defined(expected) and not live.is_ready() and automatic.id() == current_automatic_source().id() then
    actual = automatic.current()
    track = null.get(expected)
    if null.defined(actual) and request.id(track) == request.id(null.get(actual)) then
      filename = request.filename(track)
      tags = request.metadata(track)
      path = if string.match(pattern="^(/|[a-zA-Z]:[/\\\\])", filename) then null(filename) else null() end
      {path=path, title=track_tag("title", tags), artist=track_tag("artist", tags)}
    else
      empty_track_identity
    end
  else
    empty_track_identity
  end
end

def now_playing_time(_) =
  studio = live.is_ready()
  automatic = current_automatic_source()
  current = if studio then live else automatic end
  if enabled() and publishing() and current.is_ready() then
    track = if studio then null() else automatic.current() end
    elapsed = current.elapsed()
    duration = current.duration()
    if elapsed >= 0. and elapsed < infinity then
      duration = if duration > 0. and duration < infinity then null(duration) else null() end
      identity = if studio then
        {path=null(), title=track_tag("title", live_tags()), artist=track_tag("artist", live_tags())}
      else
        current_track_identity(automatic, track)
      end
      json.stringify({elapsed=elapsed, duration=duration, studio=studio,
                      path=identity.path, title=identity.title, artist=identity.artist})
    else
      "null"
    end
  else
    "null"
  end
end

server.register(namespace="tx", "status", transmitter_status)
server.register(namespace="tx", "inputs", transmitter_inputs)
server.register(namespace="tx", "level", transmitter_level)
server.register(namespace="tx", "uptime", transmitter_uptime)
server.register(namespace="tx", "start", transmitter_start)
server.register(namespace="tx", "stop", transmitter_stop)
server.register(namespace="tx", "skip", rotation_skip)
server.register(namespace="tx", "reload", rotation_reload)
server.register(namespace="tx", "sync_library", sync_library)
server.register(namespace="tx", "playlist", playlist_reload)
server.register(namespace="tx", "manual_selection", manual_selection)
server.register(namespace="tx", "scheduled_start", scheduled_start)
server.register(namespace="tx", "selection", playlist_selection)
server.register(namespace="tx", "now", now_playing_time)
server.register(namespace="tx", "cues", broadcast_cues)
