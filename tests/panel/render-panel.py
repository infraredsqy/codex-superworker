"""P10-B heavy offline render (tests/panel/render-panel.py): the real packed panel page inside
headless Chrome's sandboxed iframe. The parent test page simulates only the desktop's half of the
MCP Apps handshake and its theme notifications; every panel_projects / panel_snapshot round trip
is forwarded through the `tests/panel/panel-lab.mjs --bridge` child into the real shared App
Server — the packed MCP and HTML, an isolated CODEX_HOME, ephemeral `:read-only` threads, zero
model requests, the EXP3 ledger replay copy as the reading.

Checked here, dark and light at 1440 and 440 against the same ledger bytes: the mount and the
cwd preselection (the picker names the chat's own workspace), the nine-node board, the read
actions (the map's re-read), the drawn-out write affordances of the readonly seat, no horizontal
misalignment at either width, the theme flips without a remount, the manual workspace switch to
the bare workspace, the global empty seat, and a teardown that empties the page. Screenshots land
only in the directory given by --out (default: the ignored .tmp/p10b/render under the checkout).

usage: python tests/panel/render-panel.py [EXP3 workspace] [--out DIR]
"""
import argparse
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent

HOST = """<!doctype html><meta charset="utf-8">
<style>html,body{height:100%;margin:0}iframe{width:100%;height:100%;border:0;display:block}</style>
<iframe sandbox="allow-scripts" title="Panel"></iframe>
<script>
const frame = document.querySelector('iframe')
function send(body) { frame.contentWindow.postMessage({jsonrpc:'2.0', ...body}, '*') }
onmessage = async ({source, data}) => {
  if (source !== frame.contentWindow || data.jsonrpc !== '2.0') return
  const {method, id, params} = data
  if (method === 'lab/refresh-click') {
    window.manual = params.active
  } else if (method === 'ui/initialize') {
    send({id, result: {protocolVersion:'2026-01-26', hostInfo:{name:'Lab Host',version:'1'},
      hostCapabilities:{serverTools:{}}, hostContext:{theme:window.theme||'dark', locale:'zh-CN'}}})
  } else if (method === 'tools/call') {
    const manual = window.manual && params.name === 'panel_snapshot'
    const answer = await window.bridgeCall(JSON.stringify({tool: params.name, arguments: params.arguments, scope: window.scope}))
    send({id, result: answer.result})
    if (manual) window.refreshed = answer.result
  } else if (method === 'ui/resource-teardown') {
    send({id, result: {}})
  } else if (id === 'teardown' && data.result) {
    window.ended = true
  }
}
</script>
"""


def mount(page, setup, scope):
    """Load the packed document into the sandboxed iframe for one thread scope and wait for mount."""
    page.evaluate(
        "([doc, scope]) => { window.ended = false; window.scope = scope; window.theme = 'dark';"
        " frame.srcdoc = doc }",
        [setup["document"], scope],
    )
    panel = page.frame_locator("iframe")
    panel.locator("#superworker-root > *").first.wait_for(timeout=15000)
    status = panel.locator('[role="status"]')
    assert status.inner_text() == "", f"a fatal status line appeared: {status.inner_text()!r}"
    return panel


def switch_theme(page, panel, theme):
    page.evaluate(
        "theme => send({method:'ui/notifications/host-context-changed', params:{theme, locale:'zh-CN'}})",
        theme,
    )
    panel.locator(f'html[data-theme="{theme}"]').wait_for(timeout=6000)
    dark = panel.locator("body[data-ds-dark-theme]")
    assert (dark.count() == 1) == (theme == "dark"), f"theme {theme} did not land on the body flag"


def teardown(page, panel, label):
    page.evaluate("send({id:'teardown', method:'ui/resource-teardown', params:{}})")
    page.wait_for_function("window.ended === true", timeout=6000)
    assert panel.locator("#superworker-root > *").count() == 0, f"{label}: teardown left the mount behind"


def no_horizontal_overflow(panel, width):
    overflow = panel.locator("html").evaluate(
        "el => el.scrollWidth - el.clientWidth"
    )
    assert overflow <= 1, f"horizontal misalignment at {width}px: scrollWidth exceeds clientWidth by {overflow}px"


def manual_refresh(page, button, workspace):
    # Bracket the click dispatch on the same postMessage channel as the snapshot.
    # Focus precedes the click, timers run in other tasks, and replies can arrive later.
    button.evaluate("""button => {
        const mark = active => parent.postMessage({jsonrpc:'2.0', method:'lab/refresh-click', params:{active}}, '*')
        button.addEventListener('click', () => mark(true), {once:true})
        window.addEventListener('click', () => queueMicrotask(() => mark(false)), {once:true})
    }""")
    button.click()
    page.wait_for_function("window.manual === false && window.refreshed")
    answer = page.evaluate("window.refreshed")
    assert not answer.get("isError"), answer.get("content")
    assert answer["structuredContent"]["workspaceId"] == workspace
    assert answer["structuredContent"]["frame"]["reading"]["state"] == "records"
    assert button.is_enabled(), "the re-read action recovers after firing"


def capture(page, out, shots, name):
    page.screenshot(path=out / name, animations="disabled")
    shots.append(name)


def render_workspace_scope(page, setup, out, shots):
    """The preselected EXP3 workspace: preselection, board, refresh, readonly absence, switch."""
    page.goto("https://host.invalid/")
    panel = mount(page, setup, "a")
    name = panel.locator(".superworker-space-name")
    name.wait_for(timeout=6000)
    assert name.inner_text() == setup["titles"]["a"], (
        f"the chat cwd preselection should name {setup['titles']['a']!r}, got {name.inner_text()!r}"
    )

    for width in (1440, 440):
        page.set_viewport_size({"width": width, "height": 800})
        no_horizontal_overflow(panel, width)
        # The board: all nine nodes draw as session cards; the readonly seat draws out the write
        # affordances (no node settings opener, no planning CTA) and keeps the re-read action.
        panel.locator("#tab-nodes").click()
        cards = panel.locator('button[aria-label$="的会话"]')
        cards.first.wait_for(state="attached", timeout=10000)
        labels = cards.evaluate_all("els => els.map(e => e.getAttribute('aria-label'))")
        node_cards = [label for label in labels if " · " in label]
        assert len(node_cards) == 9, f"the board holds {len(node_cards)} node cards, expected 9: {node_cards!r}"
        assert any(label.startswith("v: DSH verified") for label in node_cards), "the verified tail node draws"
        extras = [label for label in labels if " · " not in label]
        assert len(extras) == 1, f"exactly one board-level session control rides beside the nodes: {extras!r}"
        assert panel.locator('button[title="打开节点配置"]').count() == 0, "the readonly seat must not draw node settings openers"
        assert panel.locator('button[title="开启新规划"]').count() == 0, "the readonly seat must not draw planning CTAs"
        refresh = panel.locator('button[title="重新读一遍"]')
        assert refresh.count() >= 1, "the re-read action is a read and stays available"
        capture(page, out, shots, f"a-{width}-dark.png")

        switch_theme(page, panel, "light")
        assert len([label for label in cards.evaluate_all("els => els.map(e => e.getAttribute('aria-label'))") if " · " in label]) == 9, "the light redraw keeps the nine nodes"
        capture(page, out, shots, f"a-{width}-light.png")
        switch_theme(page, panel, "dark")

    # The map's re-read is the one action the seat keeps: press it and the panel reads again.
    manual_refresh(page, refresh.first, setup["workspaces"]["a"])

    # Manual switch: the explicit pick outranks the cwd preselection and re-reads the bare pick.
    panel.locator(".superworker-space-trigger").click()
    option = panel.locator('[id^="superworker-space-opt-"]', has_text=setup["titles"]["b"])
    option.first.wait_for(timeout=6000)
    option.first.click()
    panel.locator(".superworker-space-name").filter(has_text=setup["titles"]["b"]).wait_for(timeout=6000)
    assert panel.locator(".superworker-space-name").inner_text() == setup["titles"]["b"], "the explicit pick took over the picker"
    switched = panel.locator('button[aria-label$="的会话"]')
    switched.first.wait_for(state="detached", timeout=10000)
    welcome = panel.get_by_text("欢迎使用超级工坊！")
    sentence = panel.get_by_text("当前工作区没有记录。")
    welcome.or_(sentence).first.wait_for()
    assert len([label for label in switched.evaluate_all("els => els.map(e => e.getAttribute('aria-label'))") if " · " in label]) == 0, \
        "the bare workspace draws no node cards of its own or of the previous one"
    no_horizontal_overflow(panel, 440)
    capture(page, out, shots, "a-switched-bare-440.png")
    teardown(page, panel, "workspace scope")


def render_global_scope(page, setup, out, shots):
    """The global seat: no preselection, no tab row (the nothing state), the unpicked word."""
    page.goto("https://host.invalid/")
    panel = mount(page, setup, "global")
    name = panel.locator(".superworker-space-name")
    name.wait_for(timeout=6000)
    assert name.inner_text() == "选择工作区", f"the global seat stays unpicked: {name.inner_text()!r}"
    panel.get_by_text("尚未选择工作区。").wait_for(timeout=8000)
    assert panel.locator("#tab-nodes").count() == 0, "the nothing state takes the tab row away"
    page.set_viewport_size({"width": 1440, "height": 800})
    no_horizontal_overflow(panel, 1440)
    capture(page, out, shots, "global-1440-dark.png")
    switch_theme(page, panel, "light")
    capture(page, out, shots, "global-1440-light.png")
    teardown(page, panel, "global scope")


def run(bridge, setup, out):
    shots = []
    print(f"packed page: {setup['bytes']} bytes sha256 {setup['sha256']}", flush=True)
    print(f"empty desktop answered {json.dumps(setup['emptyProjects'])} before any project existed", flush=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 800}, offline=True)
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.set_default_timeout(8000)
        page.route("**/*", lambda route: route.fulfill(body=HOST, content_type="text/html")
                   if route.request.url == "https://host.invalid/" else route.abort())
        page.expose_function("bridgeCall", lambda payload: rpc(bridge, {"action": "call", **json.loads(payload)}))
        render_workspace_scope(page, setup, out, shots)
        render_global_scope(page, setup, out, shots)
        assert not errors, errors[:3]
        browser.close()

    after = rpc(bridge, {"action": "digest"})
    assert after["ledger"] == setup["ledgerDigest"], "rendering moved a ledger byte"
    assert after["source"] == setup["sourceDigest"], "rendering moved a byte of the read-only EXP3 reference"
    return {"ok": True, "screenshots": [str(out / name) for name in shots], "pageErrors": errors}


def rpc(bridge, request):
    bridge.stdin.write(json.dumps(request) + "\n")
    bridge.stdin.flush()
    return json.loads(bridge.stdout.readline())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("exp3", nargs="?", default=None, help="the read-only EXP3 workspace path")
    parser.add_argument("--out", default=None, help="screenshot directory (ignored temp output)")
    args = parser.parse_args()
    out = Path(args.out).resolve() if args.out else (HERE.parents[1] / ".tmp" / "p10b" / "render")
    out.mkdir(parents=True, exist_ok=True)

    argv = ["node", str(HERE / "panel-lab.mjs")]
    if args.exp3:
        argv.append(args.exp3)
    argv.append("--bridge")
    with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf8") as bridge:
        try:
            setup = json.loads(bridge.stdout.readline())
            summary = run(bridge, setup, out)
            rpc(bridge, {"action": "quit"})
        finally:
            try:
                bridge.stdin.close()
            except Exception:
                pass
            bridge.wait(timeout=60)
        assert bridge.returncode == 0, f"the lab bridge exited {bridge.returncode}"
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
