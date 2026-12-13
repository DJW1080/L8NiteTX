// Keep the same figure and live meter when changing the viewing area.
const button = document.querySelector('[data-spectrum-fullscreen]');
const figure = button.closest('figure');
const panel = figure.parentElement;
const picker = document.querySelector('.footer-inner .theme-picker');
const footer = picker.parentElement;
const dialog = document.createElement('dialog');
dialog.className = 'spectrum-dialog';
dialog.setAttribute('aria-labelledby', 'spectrum-title');

function updateView() {
  const expanded = document.fullscreenElement === figure || dialog.open;
  if (expanded === figure.classList.contains('spectrum-expanded')) return;
  figure.classList.toggle('spectrum-expanded', expanded);
  // Keep the footer's single picker, including its unlocked themes and saved choice.
  const pickerFocused = picker.contains(document.activeElement);
  picker.open = false;
  if (expanded) button.before(picker);
  else footer.append(picker);
  const label = expanded ? 'Exit full screen' : 'Full screen analyser';
  button.setAttribute('aria-label', label);
  button.title = label;
  if (pickerFocused) button.focus({ preventScroll: true });
}

picker.addEventListener('change', event => {
  // Show the whole spectrum after a tap. Keep arrow-key navigation inside the list.
  if (!figure.contains(picker) || event.target.matches(':focus-visible')) return;
  picker.open = false;
  picker.querySelector('summary').focus({ preventScroll: true });
});

dialog.addEventListener('close', () => {
  panel.prepend(figure);
  dialog.remove();
  updateView();
  button.focus({ preventScroll: true });
});

document.addEventListener('fullscreenchange', updateView);
button.hidden = !(document.fullscreenEnabled || dialog.showModal);
button.addEventListener('click', async () => {
  if (dialog.open) {
    dialog.close();
    return;
  }
  if (document.fullscreenElement === figure) {
    await document.exitFullscreen();
    return;
  }
  if (document.fullscreenEnabled) {
    try {
      await figure.requestFullscreen();
      return;
    } catch { /* Use the viewport when the browser declines native full screen. */ }
  }
  if (dialog.showModal && !dialog.open) {
    document.body.append(dialog);
    dialog.append(figure);
    dialog.showModal();
    updateView();
    button.focus();
  }
});
window.addEventListener('hashchange', () => {
  if (dialog.open) dialog.close();
  if (document.fullscreenElement === figure) void document.exitFullscreen();
});
