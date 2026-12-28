"""The packed MCP Apps page in Chrome. The parent supplies the handshake and theme.
All tool calls go to an isolated real App Server, using a disposable copy of EXP3.
usage: python tests/panel/render-panel.py [EXP3 workspace] [--out DIR]
"""
import argparse
import json
import re
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent

HOST = """<!doctype html><meta charset="utf-8">
<style>html,body{height:100%;margin:0}iframe{width:100%;height:100%;border:0;display:block}</style>
<iframe sandbox="allow-scripts allow-forms" title="Panel"></iframe>
<script>
const frame = document.querySelector('iframe')
window.openedLinks = []
function send(body) { frame.contentWindow.postMessage({jsonrpc:'2.0', ...body}, '*') }
onmessage = async ({source, data}) => {
  if (source !== frame.contentWindow || data.jsonrpc !== '2.0') return
  const {method, id, params} = data
  if (method === 'lab/refresh-click') {
    window.manual = params.active
  } else if (method === 'ui/initialize') {
    send({id, result: {protocolVersion:'2026-01-26', hostInfo:{name:'Lab Host',version:'1'},
      hostCapabilities:{serverTools:{}, openLinks:{}}, hostContext:{theme:window.theme||'dark', locale:'zh-CN'}}})
  } else if (method === 'ui/open-link') {
    window.openedLinks.push(params.url)
    send({id, result:{}})
  } else if (method === 'tools/call') {
    const manual = window.manual && params.name === 'panel_snapshot'
    const answer = await window.bridgeCall(JSON.stringify({tool: params.name, arguments: params.arguments, scope: window.scope}))
    send({id, result: answer.result})
    if (params.name === 'panel_prefs' && params.arguments.patch?.lastWorkspaceId) {
      window.lastWorkspaceId = answer.result.structuredContent?.prefs?.lastWorkspaceId
    }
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
    status = panel.locator('#panel-status')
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


def render_workspace_scope(page, setup, out, shots, bridge):
    """The preselected EXP3 workspace: preselection, board, refresh, and switch."""
    page.goto("https://host.invalid/")
    panel = mount(page, setup, "a")
    panel.get_by_text("跳过", exact=True).first.click()
    name = panel.locator(".superworker-space-name")
    name.wait_for(timeout=6000)
    assert name.inner_text() == setup["titles"]["a"], (
        f"the chat cwd preselection should name {setup['titles']['a']!r}, got {name.inner_text()!r}"
    )

    for width in (1440, 440):
        page.set_viewport_size({"width": width, "height": 800})
        no_horizontal_overflow(panel, width)
        # Read the replay before changing any records.
        panel.locator("#tab-nodes").click()
        cards = panel.locator('button[aria-label$="的会话"]')
        cards.first.wait_for(state="attached", timeout=10000)
        labels = cards.evaluate_all("els => els.map(e => e.getAttribute('aria-label'))")
        node_cards = [label for label in labels if " · " in label]
        assert len(node_cards) == 9, f"the board holds {len(node_cards)} node cards, expected 9: {node_cards!r}"
        assert any(label.startswith("v: DSH verified") for label in node_cards), "the verified tail node draws"
        extras = [label for label in labels if " · " not in label]
        assert len(extras) == 1, f"exactly one board-level session control rides beside the nodes: {extras!r}"
        assert panel.locator('button[title="打开节点配置"]').count() > 0, "node settings available"
        refresh = panel.locator('button[title="重新读一遍"]')
        assert refresh.count() >= 1, "the re-read action is a read and stays available"
        capture(page, out, shots, f"a-{width}-dark.png")

        switch_theme(page, panel, "light")
        assert len([label for label in cards.evaluate_all("els => els.map(e => e.getAttribute('aria-label'))") if " · " in label]) == 9, "the light redraw keeps the nine nodes"
        capture(page, out, shots, f"a-{width}-light.png")
        switch_theme(page, panel, "dark")

    # Manual re-read remains available.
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
    # Add a project in the desktop while the panel stays mounted on a manual pick.
    panel.locator(".superworker-space-trigger").click()
    added = rpc(bridge, {"action": "add-project"})
    option = panel.locator('[id^="superworker-space-opt-"]', has_text=added["title"])
    option.wait_for(timeout=12000)
    assert name.inner_text() == setup["titles"]["b"], "refresh lost the manual pick"
    option.click()
    name.filter(has_text=added["title"]).wait_for()
    assert panel.locator(".superworker-space-trigger").get_attribute("title") == added["root"]
    page.wait_for_function("root => window.lastWorkspaceId === root", arg=added["root"])
    no_horizontal_overflow(panel, 440)
    capture(page, out, shots, "a-switched-bare-440.png")
    teardown(page, panel, "workspace scope")
    return added["title"]


def render_global_scope(page, setup, out, shots, remembered):
    """The global seat restores the last choice across page loads."""
    page.goto("https://host.invalid/")
    panel = mount(page, setup, "global")
    name = panel.locator(".superworker-space-name")
    name.wait_for(timeout=6000)
    assert name.inner_text() == remembered
    page.set_viewport_size({"width": 1440, "height": 800})
    no_horizontal_overflow(panel, 1440)
    capture(page, out, shots, "global-1440-dark.png")
    switch_theme(page, panel, "light")
    capture(page, out, shots, "global-1440-light.png")
    # A new panel keeps the guide decision and the saved workspace.
    assert not panel.get_by_text("跳过", exact=True).first.is_visible()
    panel.locator(".superworker-space-trigger").click()
    panel.locator('[id^="superworker-space-opt-"]', has_text=setup["titles"]["a"]).first.click()
    panel.locator(".superworker-space-name").filter(has_text=setup["titles"]["a"]).wait_for()
    # Without a source chat, all three settings scopes must follow the explicit workspace.
    panel.locator("#tab-nodes").click()
    panel.locator("button.superworker-inspector-open").click()
    panel.locator(".superworker-inspector-body").get_by_text("本机模型", exact=True).first.wait_for()
    panel.locator(".superworker-inspector-close").click()
    settings = panel.get_by_role("button", name="设置", exact=True)
    settings.click()
    config = panel.locator("#pane-config")
    config.get_by_text("项目默认", exact=True).first.click()
    config.get_by_text("运行参数", exact=True).first.wait_for()
    config.get_by_text("单条管线", exact=True).first.click()
    config.get_by_text("管线常用", exact=True).first.wait_for()
    settings.click()
    panel.get_by_text("更多", exact=True).first.click()
    panel.get_by_text("灵感", exact=True).first.click()
    panel.get_by_role("button", name="记一条灵感").first.click()
    title = "P11 · 写入选中的副本"
    panel.get_by_placeholder("记一条灵感").fill(title)
    panel.get_by_role("button", name="添加", exact=True).click()
    panel.get_by_text(title, exact=True).first.wait_for()
    assert not panel.get_by_placeholder("记一条灵感").is_visible()
    capture(page, out, shots, "global-spark.png")
    teardown(page, panel, "global scope")


def render_model_picker(page, setup, out, shots):
    # A mouse press inside the embedded picker must not dismiss the list before click.
    page.goto("https://host.invalid/")
    panel = mount(page, setup, "global")
    panel.get_by_role("button", name="设置", exact=True).click()
    panel.get_by_text("通用能力", exact=True).click()
    panel.get_by_text("通用核心", exact=True).click()
    picker = panel.get_by_role("button", name="默认模型与思考强度", exact=True)
    picker.click()
    panel.get_by_text("模型", exact=True).first.click()
    panel.locator('[role="option"][title="gpt-6-luna"]').click()
    picker.filter(has_text="Luna").click()
    panel.get_by_text("思考强度", exact=True).first.click()
    panel.locator('[role="option"][data-effort="high"]').click()
    picker.filter(has_text="高").wait_for()
    capture(page, out, shots, "model-picker.png")
    teardown(page, panel, "model picker")


def render_current_run(page, setup, out, shots, bridge):
    """Launch from the global panel, then see the session, reply and settlement without reopening."""
    run = rpc(bridge, {"action": "prepare-run"})
    assert "node" in run, run
    page.goto("https://host.invalid/")
    panel = mount(page, setup, "global")
    panel.locator(".superworker-space-trigger").click()
    panel.locator('[id^="superworker-space-opt-"]', has_text=setup["titles"]["b"]).first.click()
    panel.get_by_role("button", name="开始推进").click()
    panel.locator(".superworker-oplate-n", has_text=run["title"]).wait_for(timeout=12000)
    panel.locator(".superworker-obadge-wave").wait_for()
    panel.locator(".superworker-ofeed", has_text="/sw-conduct").wait_for()
    panel.locator(".superworker-ocorner", has_text=re.compile(r"[2-9]秒")).wait_for()
    capture(page, out, shots, "current-running.png")
    reply = "Local model finished the sample."
    assert rpc(bridge, {"action": "reply", "text": reply}) == {"requests": 1}
    panel.locator(".superworker-ofeed", has_text=reply).wait_for(timeout=12000)
    capture(page, out, shots, "current-reply.png")

    # The mock model only replies. Deliver its work through the real conductor commands.
    for word, args in [
        ("handoff", ["p11", run["node"], "completed", "-s", reply, "-o",
                     '{"deliverable":"sample","acceptance":"verified","touched":"fixture"}']),
        ("settle", [run["node"], "--json"]),
    ]:
        answer = rpc(bridge, {"action": "call", "scope": "b", "tool": "superworker",
                              "arguments": {"cwd": setup["workspaces"]["b"], "word": word, "args": args}})
        assert not answer["result"].get("isError"), answer
    panel.locator(".superworker-oplate-n").wait_for(state="detached", timeout=12000)
    panel.locator(".superworker-ofin-title, .superworker-oidle.is-done").first.wait_for()
    capture(page, out, shots, "current-done.png")

    # Use the actual recorded chat after it leaves the activity list.
    snapshot = rpc(bridge, {"action": "call", "scope": "b", "tool": "panel_snapshot",
                            "arguments": {"workspaceId": setup["workspaces"]["b"]}})["result"]["structuredContent"]
    note = json.loads(snapshot["frame"]["sessions"]["notes"][run["node"] + ".json"])
    thread_id = note["run"][-1]["session"]
    assert thread_id in snapshot["knownSessionIds"] and not snapshot["activity"], snapshot["activity"]
    panel.get_by_text("概览", exact=True).click()
    card = panel.locator(f'.superworker-mnode[data-id="{run["node"]}"][title*="长按进入这条会话"]')
    card.click()
    assert page.evaluate("window.openedLinks") == []
    card.hover()
    page.mouse.down()
    page.wait_for_function("window.openedLinks.length === 1", timeout=2500)
    page.mouse.up()
    assert page.evaluate("window.openedLinks") == [f"codex://threads/{thread_id}"]
    teardown(page, panel, "current session")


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
        listing = rpc(bridge, {"action": "call", "scope": "global", "tool": "panel_projects",
                               "arguments": {}})["result"]["structuredContent"]
        page.goto("https://host.invalid/")
        first = mount(page, setup, "global")
        first.locator(".superworker-space-name").filter(has_text=listing["items"][0]["title"]).wait_for()
        teardown(page, first, "first global open")

        remembered = render_workspace_scope(page, setup, out, shots, bridge)
        assert rpc(bridge, {"action": "digest"})["ledger"] == setup["ledgerDigest"]
        render_global_scope(page, setup, out, shots, remembered)
        render_model_picker(page, setup, out, shots)
        reply = rpc(bridge, {"action": "call", "scope": "a", "tool": "panel_query",
                             "arguments": {"workspaceId": "", "action": "readGlobalConfig", "args": []}})
        entries = reply["result"]["structuredContent"]["value"]["entries"]
        assert entries["model"]["value"]["codex"] == {"model": "gpt-6-luna", "effort": "high"}
        render_current_run(page, setup, out, shots, bridge)
        assert not errors, errors[:3]
        browser.close()

    after = rpc(bridge, {"action": "digest"})
    assert after["ledger"] != setup["ledgerDigest"], "the spark did not land"
    reply = rpc(bridge, {"action": "call", "scope": "b", "tool": "panel_snapshot",
                         "arguments": {"workspaceId": setup["workspaces"]["a"]}})
    reading = reply["result"]["structuredContent"]["frame"]["reading"]
    assert json.dumps(reading, ensure_ascii=False).count("P11 · 写入选中的副本") == 1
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
    out = Path(args.out).resolve() if args.out else (HERE.parents[1] / ".tmp" / "panel" / "render")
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
