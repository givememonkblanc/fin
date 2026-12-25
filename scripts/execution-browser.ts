import { testTabs } from "./test-tabs";

// Hold requests until both real chat tabs have clicked the same pending cards.
export async function approvalTabs(dir: string, url: string, token: string) {
  const { tabs, close, evaluate } = await testTabs(dir);
  try {
    for (const tab of tabs) {
      await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `
        const real = window.fetch;
        window.queue = [];
        window.fetch = (path, init) => {
          if (!String(path).endsWith('/resolve')) return real(path, init);
          window.queue.push({ path, init, ts: performance.now() });
          // Response recovery is tested by K5. Here we want no post-action refresh storm.
          return new Promise(() => {});
        };
        window.release = () => Promise.all(window.queue.map(async ({path, init}) => {
          const res = await real(path, init);
          await res.text();
          return res.status;
        }));
      ` });
    }
    let batch = 0;
    return {
      close,
      async run(ids: string[], mode: "double" | "tabs" | "reject") {
        const use = mode === "tabs" ? tabs : tabs.slice(0, 1);
        const link = url + "/?batch=" + ++batch + "&token=" + token;
        const expected = ids.flatMap(id => Array(mode === "double" ? 2 : 1).fill("/api/approvals/" + id + "/resolve")).sort();
        await Promise.all(use.map(async tab => {
          await evaluate(tab, "location.href = " + JSON.stringify(link));
          const selector = ".approval-card:not(.resolved) .approval-actions ." + (mode === "reject" ? "soft" : "primary");
          for (let i = 0; i < 300; i++) {
            await Bun.sleep(50);
            const count = await evaluate<number>(tab, `location.search === '?batch=${batch}' && document.querySelectorAll('${selector}').length`);
            if (count === ids.length) break;
          }
          const requests = await evaluate<{ path: string; ts: number }[]>(tab, `(() => {
            for (const b of document.querySelectorAll('${selector}')) {
              b.click();
              if (${mode === "double"}) b.click();
            }
            return window.queue.map(({path,ts})=>({path,ts}));
          })()`);
          if (JSON.stringify(requests.map(x => x.path).sort()) !== JSON.stringify(expected)) {
            throw new Error("Wrong approval set in batch " + batch + ", received " + requests.length + "/" + expected.length);
          }
          if (mode === "double" && requests.some((x, i) => i % 2 && x.ts - requests[i - 1].ts > 100)) {
            throw new Error("Double click exceeded 100ms");
          }
        }));
        const responses = await Promise.all(use.map(tab => evaluate<number[]>(tab, "window.release()")));
        if (responses.flat().some(s => s !== 200)) throw new Error("Approval request failed");
        await Promise.all(use.map(tab => evaluate(tab, "location.href = 'about:blank'")));
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
