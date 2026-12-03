// A deliberate main-thread busy loop well over the 75 ms gate. It is 400 ms, not
// 100, so an end-to-end assertion that the sampler recorded it cannot race with
// pi's own startup work on a loaded runner; the 100 ms case lives in the probe
// unit test, where nothing else runs.
export default function (pi) {
  pi.on("session_start", async () => {
    const end = Date.now() + 400;
    while (Date.now() < end) {
      // deliberate: this is the block the check exists to catch
    }
  });
}
