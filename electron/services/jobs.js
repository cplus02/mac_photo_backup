'use strict';

function createJobs() {
  let active;
  function assertIdle() {
    if (active) throw new Error('已有進行中的工作，請先取消或等它結束');
  }
  async function run(kind, work, onWait) {
    const previous = active;
    if (previous) {
      const canWait = previous.kind === 'autoVerify' || (previous.kind === 'scan' && kind === 'backup');
      if (!onWait || !canWait) assertIdle();
    }
    // 等待者立即接手鎖並共用取消訊號，不讓其他工作排在尚未啟動的掃描後面。
    const controller = previous?.controller || new AbortController();
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const job = active = { kind: previous ? 'waiting' : kind, controller, done };
    try {
      if (previous) {
        onWait(previous.kind);
        await previous.done;
        if (controller.signal.aborted) {
          const interrupted = { interrupted: true, total: 0 };
          return kind === 'scan' ? interrupted : { summary: interrupted };
        }
        job.kind = kind;
      }
      return await work(controller.signal);
    } finally {
      if (active === job) active = null;
      finish();
    }
  }
  /** 等目前的工作（含剛接手鎖的排隊者）全部結束；給 App 啟動批次等鎖用。 */
  async function whenIdle() {
    while (active) await active.done;
  }
  return {
    run, assertIdle, whenIdle,
    get busy() { return Boolean(active); },
    cancel() {
      if (!active) return false;
      active.controller.abort();
      return true;
    },
  };
}

module.exports = { createJobs };
