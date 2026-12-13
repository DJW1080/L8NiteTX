import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});
const options = { skip: playwright ? false : 'requires Playwright and Chrome', timeout: 30000 };

test('listener graphic equaliser processes a single stereo path in Chrome', options, async t => {
  const module = await readFile(new URL('../public/assets/player-equaliser.js', import.meta.url));
  const browser = await playwright.chromium.launch({ channel: 'chrome', args: ['--mute-audio'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  for (const rate of [44100, 48000]) {
    await t.test(rate + ' Hz', async () => {
      const result = await page.evaluate(async ({ url, rate }) => {
        const { createEqualiser } = await import(url);
        const gains = db => [0, 0, 0, 0, 0, db, 0, 0, 0, 0];
        const stages = [
          ['flat', gains(0)], ['cut', gains(-12)], ['boost', gains(12)],
          ['adjacent', [0, 0, 0, 0, 12, 12, 12, 0, 0, 0]],
          ['bypass', gains(12)], ['reset', gains(0)], ['disconnect'],
        ];
        const context = new OfflineAudioContext(2, rate * stages.length, rate);
        const equaliser = createEqualiser(context, context.destination);
        const source = context.createBufferSource();
        const original = source.buffer = context.createBuffer(2, context.length, rate);
        // A near-full-scale centre frequency on the left and a low reference
        // tone on the right make changes to the stereo image measurable.
        const frequencies = [1000, 125];
        frequencies.forEach((hz, channel) => {
          const samples = original.getChannelData(channel);
          for (let i = 0; i < samples.length; i++) samples[i] = .95 * Math.sin(2 * Math.PI * hz * i / rate);
        });
        source.connect(equaliser.input);
        source.start();
        equaliser.set(stages[0][1], true);
        const stops = stages.slice(1).map((_, i) => context.suspend(i + 1));
        const rendering = context.startRendering();
        for (let i = 1; i < stages.length; i++) {
          await stops[i - 1];
          const [name, values] = stages[i];
          if (name === 'disconnect') equaliser.disconnect();
          else equaliser.set(values, name !== 'bypass');
          await context.resume();
        }
        const rendered = await rendering;
        // Headroom must also protect the transitions while the filters ramp.
        for (let channel = 0; channel < 2; channel++) {
          if (rendered.getChannelData(channel).some(v => !Number.isFinite(v) || Math.abs(v) > 1)) {
            throw new Error('Invalid or clipped sample in channel ' + channel);
          }
        }
        const results = {};
        stages.forEach(([name], stage) => {
          const end = (stage + 1) * rate;
          // Ignore smoothing, then measure whole cycles of both tones.
          const count = rate / 5;
          results[name] = frequencies.map((_, channel) => {
            const input = original.getChannelData(channel);
            const output = rendered.getChannelData(channel);
            let peak = 0, error = 0, sin = 0, cos = 0;
            for (let i = end - count; i < end; i++) {
              const angle = 2 * Math.PI * frequencies[1 - channel] * i / rate;
              sin += output[i] * Math.sin(angle);
              cos += output[i] * Math.cos(angle);
              peak = Math.max(peak, Math.abs(output[i]));
              error = Math.max(error, Math.abs(output[i] - input[i]));
            }
            return { peak, error, bleed: 2 * Math.hypot(sin, cos) / count };
          });
        });
        return results;
      }, { rate, url: 'data:text/javascript;base64,' + module.toString('base64') });

      for (const stage of ['flat', 'bypass', 'reset']) {
        for (const { error } of result[stage]) assert.ok(error < .0001, stage + ' changed the dry signal by ' + error);
      }
      for (const stage of ['cut', 'boost', 'adjacent']) {
        for (const { peak, bleed } of result[stage]) {
          assert.ok(peak > .01, stage + ' unexpectedly silenced a channel');
          assert.ok(bleed < .0001, stage + ' leaked the opposite channel at ' + bleed);
        }
      }
      const ratio = ([left, right]) => left.peak / right.peak;
      assert.ok(ratio(result.cut) < .35, '1 kHz should fall relative to 125 Hz');
      assert.ok(ratio(result.boost) > 3, '1 kHz should rise relative to 125 Hz');
      assert.ok(result.disconnect.every(channel => channel.peak === 0), 'disconnected graph still audible');
    });
  }
  assert.deepEqual(errors, []);
});
