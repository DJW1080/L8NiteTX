// Chromium can identify the Windows generation. Linux browsers generally omit
// the distribution, so each installer checks the OS before changing the PC.
export async function encoderPlatform(client = navigator) {
  const hints = client.userAgentData;
  const platform = hints?.platform || client.platform || '';
  const ua = client.userAgent;
  if (hints?.mobile || /Android|iPhone|iPad|iPod|CrOS/i.test(ua)) return null;
  if (/^Win/i.test(platform)) {
    try {
      const version = await hints?.getHighEntropyValues(['platformVersion']);
      if (version?.platformVersion && Number.parseInt(version.platformVersion, 10) < 13) return null;
    } catch { /* A browser can withhold version hints. The installer checks the build. */ }
    return 'windows';
  }
  return /^Linux/i.test(platform) ? 'mint' : null;
}

async function setupInstall(section) {
  const platform = await encoderPlatform();
  const windows = section.querySelector('[data-install-windows]');
  const mint = section.querySelector('[data-install-mint]');
  const hint = section.querySelector('[data-install-hint]');
  windows.hidden = platform !== 'windows';
  mint.hidden = platform !== 'mint';
  if (platform === 'windows') {
    hint.textContent = 'Open the downloaded installer to check Windows 11, install missing tools and add the encoder to Start.';
  } else if (platform === 'mint') {
    hint.textContent = 'Open the downloaded .deb with Package Installer and choose Install Package. Mint installs the required tools and adds the encoder to your applications menu.';
  } else {
    hint.textContent = 'The desktop encoder supports Windows 11 and Linux Mint.';
  }
  hint.hidden = false;
}

const section = document.querySelector('[data-encoder-install]');
if (section) void setupInstall(section);
