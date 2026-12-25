/**
 * Platform / PWA viewport & standalone chrome adjustments (iOS / Android).
 */
export function bindStandaloneViewport(targetEl) {
  if (!navigator.standalone || !targetEl) return () => {};
  // iOS can exclude the status bar from 100dvh even with viewport-fit=cover.
  const syncScreenHeight = () => {
    const fullWidth = window.innerWidth === screen.width;
    targetEl.style.setProperty('--standalone-height', fullWidth ? `${screen.height}px` : '');
  };
  syncScreenHeight();
  window.addEventListener('resize', syncScreenHeight);
  return () => window.removeEventListener('resize', syncScreenHeight);
}
