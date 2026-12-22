'use strict';

function createJobs() {
  let active;
  function assertIdle() {
    if (active) throw new Error('已有進行中的工作，請先取消或等它結束');
  }
  async function run(kind, work, onWait) {
    const scan = active;
    if (scan && !(onWait && scan.kind === 'scan')) assertIdle();
    // 等待者立即接手鎖，沿用掃描的取消訊號；掃描收尾不可解開等待者的鎖。
    const controller = scan?.controller || new AbortController();
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const job = active = { kind, controller, done };
    try {
      if (scan) {
        onWait();
        await scan.done;
        if (controller.signal.aborted) return { summary: { interrupted: true, total: 0 } };
      }
      return await work(controller.signal);
    } finally {
      if (active === job) active = null;
      finish();
    }
  }
  return {
    run, assertIdle,
    get busy() { return Boolean(active); },
    cancel() {
      if (!active) return false;
      active.controller.abort();
      return true;
    },
  };
}

module.exports = { createJobs };
