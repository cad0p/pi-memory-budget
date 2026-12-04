// Nothing freeze-worthy: a session_start handler that touches no subprocess and
// no large file. Every counted class must be 0 for this fixture.
export default function (pi) {
  pi.on("session_start", async () => {
    const started = Date.now();
    if (started < 0) throw new Error("unreachable");
  });
}
