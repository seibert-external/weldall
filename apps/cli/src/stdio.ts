// Every line the CLI prints goes through these two functions instead of console.log and
// console.error. The standalone CLI runs on Bun, whose console methods write the file descriptor
// directly. Once process.stdout or process.stderr exists (chalk and ink create both), that
// descriptor is non-blocking, and when a pipe reader falls behind, Bun silently drops everything
// past the pipe buffer: `weldall request … | jq` got the first 64 KiB of a 178 KB response.
// The Node stream API queues what the pipe cannot take yet and keeps the process alive until it is
// written, in Bun and in Node alike.

/** Writes one line to stdout without losing output a pipe reader has not taken yet. */
export const printLine = (text = "") => {
  process.stdout.write(`${text}\n`);
};

/** Writes one line to stderr without losing output a pipe reader has not taken yet. */
export const printErrorLine = (text = "") => {
  process.stderr.write(`${text}\n`);
};
