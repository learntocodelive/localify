// A successful play() (even a "playing" event) can leave the media clock
// frozen after a background pause. Verify progress on the same audio element.
export function resumeAudio(audio, signal) {
  return new Promise((resolve, reject) => {
    let baseline = audio.currentTime;
    let timer;
    let attempt = 0;
    let finished = false;

    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      audio.removeEventListener('timeupdate', checkProgress);
      audio.removeEventListener('seeked', resetBaseline);
      audio.removeEventListener('play', watchForPause);
      audio.removeEventListener('pause', onPause);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve();
    }

    function cancel() {
      finish(new DOMException('Resume cancelled', 'AbortError'));
    }

    function resetBaseline() {
      baseline = audio.currentTime;
    }

    // A queued pause from before this resume must not cancel the new attempt.
    function watchForPause() {
      audio.addEventListener('pause', onPause);
    }

    function onPause() {
      if (audio.paused && !audio.ended) cancel();
    }

    function checkProgress() {
      if (!audio.paused && !audio.seeking && audio.currentTime - baseline >= 0.05) finish();
    }

    function start() {
      const current = ++attempt;
      try {
        // Keep the initial call inside the original Media Session action.
        Promise.resolve(audio.play()).catch((err) => {
          // pause() during recovery can reject the previous play promise.
          if (current === attempt) finish(err);
        });
        timer = setTimeout(checkStall, 1500);
      } catch (err) {
        finish(err);
      }
    }

    function checkStall() {
      checkProgress();
      if (finished || audio.ended) return finish();
      // Give real network buffering a chance before interrupting it.
      if (audio.seeking || audio.readyState < 3) {
        timer = setTimeout(recover, 10000);
      } else {
        recover();
      }
    }

    function recover() {
      checkProgress();
      if (finished || audio.ended) return finish();
      audio.removeEventListener('pause', onPause);
      audio.pause();
      if (attempt === 1) {
        // One pause/play cycle preserves the position, source, and cached data.
        resetBaseline();
        start();
      } else {
        finish(new DOMException('Audio stalled. Tap Play to resume.', 'PlaybackStalledError'));
      }
    }

    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    audio.addEventListener('play', watchForPause);
    audio.addEventListener('timeupdate', checkProgress);
    audio.addEventListener('seeked', resetBaseline);
    start();
  });
}
