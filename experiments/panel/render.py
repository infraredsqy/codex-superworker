"""Headless test of our own HTML in a sandboxed frame. The desktop renderer is simulated."""
import json
import subprocess
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / ".tmp" / "p10a" / "render"
OUT.mkdir(parents=True, exist_ok=True)

HOST = """
<style>body{margin:0}iframe{width:100%;height:100%;border:0;display:block}</style>
<iframe sandbox="allow-scripts" title="Panel"></iframe>
<script>
const frame = document.querySelector('iframe')
function send(body) { frame.contentWindow.postMessage({jsonrpc:'2.0', ...body}, '*') }
onmessage = async ({source, data}) => {
  if (source !== frame.contentWindow || data.jsonrpc !== '2.0') return
  const {method, id, params} = data
  if (method === 'ui/initialize') {
    send({id, result: {protocolVersion:'2026-01-26', hostInfo:{name:'Test Host',version:'1'},
      hostCapabilities:{serverTools:{}}, hostContext:{theme:'dark',locale:'zh-CN'}}})
  } else if (method === 'tools/call' && params.name === 'snapshot') {
    send({id, result:await window.snapshot()})
  } else if (id === 'end' && data.result) {
    window.ended = true
  }
}
</script>
"""

def run(process):
    def rpc(action, scope):
        process.stdin.write(json.dumps(dict(action=action, scope=scope)) + "\n")
        process.stdin.flush()
        return json.loads(process.stdout.readline())

    print(process.stdout.readline().strip(), flush=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 800}, offline=True)
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.on("console", lambda msg: print("console", msg.text[:180]) if msg.type == "error" else None)
        page.set_default_timeout(6000)
        page.route("**/*", lambda route: route.fulfill(body=HOST, content_type="text/html")
                   if route.request.url == "https://host.invalid/" else route.abort())
        page.expose_function("snapshot", lambda: rpc("snapshot", scope))
        for scope, width in [(0, 1440), (2, 440)]:
            page.set_viewport_size({"width": width, "height": 800})
            page.goto("https://host.invalid/")
            page.evaluate("doc => {window.ended = false; frame.srcdoc = doc}", rpc("html", scope)["document"])
            panel = page.frame_locator("iframe")
            panel.locator("#refresh:enabled").wait_for()
            label = panel.locator("#status")
            before = label.inner_text()
            assert "9 节点" in before, before
            panel.locator("#refresh").click()
            panel.locator("#refresh:enabled").wait_for()
            assert label.inner_text() != before
            panel.get_by_text("概览", exact=True).click()
            panel.locator("body[data-ds-dark-theme]").wait_for()
            for prefix in ("s:", "t1:", "m1:", "b1:", "b2:", "u:", "f1:", "f2:", "v:"):
                panel.locator(f'button[title^="{prefix}"]').wait_for(state="attached")
            page.wait_for_timeout(700)  # upstream map fit animation
            print(width, label.inner_text(), "DAG 9/9", flush=True)
            page.screenshot(path=OUT / f"{width}.png")
            page.evaluate("send({method:'ui/notifications/host-context-changed',params:{theme:'light'}})")
            panel.locator('html[data-theme="light"]').wait_for()
            assert not panel.locator("body[data-ds-dark-theme]").count()
            page.wait_for_timeout(260)
            page.screenshot(path=OUT / f"{width}-light.png")
            if width == 440:
                panel.get_by_text("明细", exact=True).click()
                panel.locator(".superworker-rowhead", has_text="exp3-mixed · cross-host relay").click()
                panel.get_by_text("t1: Codex top-arm", exact=True).filter(visible=True).first.wait_for()
                page.wait_for_timeout(300)
                page.screenshot(path=OUT / "details.png")
                page.set_viewport_size({"width": 760, "height": 630})
                assert panel.locator("body").evaluate("b => b.clientWidth === 760 && b.clientHeight === 630")
            page.evaluate("send({id:'end',method:'ui/resource-teardown',params:{}})")
            page.wait_for_function("window.ended === true")
            assert not panel.locator("#superworker-root > *").count()
        assert not errors, errors[:3]
        browser.close()

if __name__ == "__main__":
    with subprocess.Popen(["node", str(HERE / "check.mjs"), sys.argv[1], "--bridge"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf8") as child:
        try:
            run(child)
        finally:
            child.stdin.close()
            child.wait(timeout=25)
        assert child.returncode == 0
