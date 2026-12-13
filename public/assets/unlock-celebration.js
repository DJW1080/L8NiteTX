const notice = document.querySelector('[data-new-unlocks]');
const messages = new Map([
  ['balance', 'Speaker balance unlocked'],
  ['bonus-themes', 'Themes unlocked · L8Nite, Tech and Sea Glass'],
  ['equaliser', 'Graphic equaliser unlocked']
]);
const unlocks = (notice?.dataset.newUnlocks || '').split(' ').filter(key => messages.has(key));

function burst(layer, origin, delay) {
  const spread = Math.min(innerWidth * 0.48, 360);
  for (let i = 0; i < 30; i++) {
    const piece = document.createElement('i');
    layer.append(piece);
    const distance = (Math.random() - 0.5) * spread * 2;
    const spin = (Math.random() - 0.5) * 680;
    piece.animate([
      { transform: `translate(${origin}px, 0) rotate(0deg)`, opacity: 0 },
      { transform: `translate(${origin + distance * .5}px, ${-20 - Math.random() * 65}px) rotate(${spin * .3}deg)`, opacity: 1, offset: .21 },
      { transform: `translate(${origin + distance}px, ${110 + Math.random() * 125}px) rotate(${spin}deg)`, opacity: 0 }
    ], { duration: 1000 + Math.random() * 500, delay: delay + Math.random() * 110, easing: 'ease-out' });
  }
}

function celebrate() {
  if (document.hidden) return;
  document.removeEventListener('visibilitychange', celebrate);
  const layer = document.createElement('div');
  layer.className = 'unlock-confetti';
  layer.setAttribute('aria-hidden', 'true');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const stopMotion = () => layer.remove();
  const dismiss = () => {
    clearTimeout(timer);
    stopMotion();
    motion.removeEventListener('change', stopMotion);
    window.removeEventListener('pagehide', dismiss);
    notice.replaceChildren();
  };
  const timer = setTimeout(dismiss, 4600);
  window.addEventListener('pagehide', dismiss, { once: true });
  if (!motion.matches && typeof layer.animate === 'function') {
    document.body.append(layer);
    motion.addEventListener('change', stopMotion, { once: true });
  }
  unlocks.forEach((key, index) => {
    const line = document.createElement('span');
    line.textContent = messages.get(key);
    notice.append(line);
    if (layer.isConnected) {
      const origin = unlocks.length === 1 ? 0 : (index ? 1 : -1) * Math.min(innerWidth * .19, 125);
      burst(layer, origin, index * 450);
    }
  });
}

if (unlocks.length) {
  if (document.hidden) document.addEventListener('visibilitychange', celebrate);
  else celebrate();
}
