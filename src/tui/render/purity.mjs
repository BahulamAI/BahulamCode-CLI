export function createStreamRouter(opts = {}) {
  const stdout = opts.stdout ?? ((line) => console.log(line));
  const stderr = opts.stderr ?? ((line) => console.error(line));
  const stateSink = opts.stateSink ?? ((jsonText) => {});
  const emitContractStdout = opts.emitContractStdout === true;
  const delimiter = opts.delimiter ?? "\n";
  let contractWritten = false;
  return {
    emitContractStdout,
    contractsWritten: () => (contractWritten ? 1 : 0),
    writeHuman(line) {
      const target = emitContractStdout ? stderr : stdout;
      target(String(line) + delimiter);
    },
    writeContract(payload) {
      const json = typeof payload === "string" ? payload : JSON.stringify(payload);
      contractWritten = true;
      if (emitContractStdout) {
        stdout(json + delimiter);
      } else {
        stateSink(json + delimiter);
      }
      return json;
    },
  };
}