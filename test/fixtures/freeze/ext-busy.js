// A deliberate main-thread busy loop well over the 75 ms gate. It is 400 ms, not
// 100, so an end-to-end assertion that the sampler recorded it cannot race with
// pi's own startup work on a loaded runner; the 100 ms case lives in the probe
// unit test, where nothing else runs.
//
// What the e2e asserts is the CPU it burns (measured directly, so a starved
// runner cannot hide it) plus the qualification rule itself: qualified means
// the process's own CPU covered at least half the gap. On a heavily descheduled
// runner the same 400 ms of CPU can sit inside a longer wall gap, and then the
// gap is correctly reported as unqualified — that is the noise filter working,
// not a lost measurement.
export default function (pi) {
  pi.on("session_start", async () => {
    const end = Date.now() + 400;
    while (Date.now() < end) {
      // deliberate: this is the block the check exists to catch
    }
  });
}
