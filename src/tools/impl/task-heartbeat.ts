export const heartbeatClock = {
  now: () => Date.now(),
  schedule(callback: () => void, delay: number) {
    const timer = setTimeout(callback, delay);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export function startTaskHeartbeat(
  startedAt: number,
  notify: (now: number) => void,
  clock = heartbeatClock,
) {
  let delay = 180_000;
  let cancel = clock.schedule(
    tick,
    Math.max(0, startedAt + 90_000 - clock.now()),
  );

  function tick() {
    cancel = clock.schedule(tick, delay);
    delay = 300_000;
    notify(clock.now());
  }

  return () => cancel();
}
