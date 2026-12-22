'use strict';

function createJobs() {
  let active;
  function assertIdle() {
    if (active) throw new Error('已有進行中的工作，請先取消或等它結束');
  }
  async function run(kind, work, onWait) {
    const previous = active;
    if (previous && !(onWait && (previous.kind === 'scan' || previous.kind === 'autoVerify'))) assertIdle();
    // 備份立即接手鎖並共用取消訊號；前一項工作收尾時不能解開等待者的鎖。
    const controller = previous?.controller || new AbortController();
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const job = active = { kind, controller, done };
    try {
      if (previous) {
        onWait(previous.kind);
        await previous.done;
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
