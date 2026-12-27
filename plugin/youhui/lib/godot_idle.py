"""
角色待机插件 · Godot 工程生成器（原创实现，2026-12-27）

输入：idle_kit 写的 manifest.json（对齐的透明前景层，底到顶）
输出：一个可直接用 Godot 4.5 打开/运行的工程：
  project.godot / main.tscn / idle_actor.gd / rig_motion.json / layers_png/*.png

骨骼结构（按层名自动推断，可在 rig.json 里看/改）：
  Root（脚底中心，不动）
   ├─ torso（腰为支点，微小旋转 + 上下起伏）
   │   ├─ head（颈为支点，延迟小摆）
   │   ├─ arm_l / arm_r（肩为支点，左右相反的小摆，延迟错开）
   │   ├─ prop（法杖/武器，随躯干轻摆）
   │   └─ cape / hair / tail（上沿为支点，软片延迟摆动）
   └─ legs（静态，接地）
每层是挂在骨上的 Sprite2D（整张画布对齐，centered=false）。
没有抄参考 skill 的行文，生成的场景/脚本都是我们自己写的。
"""
from __future__ import annotations

import json
import math
import os
import shutil
from pathlib import Path

# 各层名 → 支点/动作倾向。amp_rot 单位：度；amp_x/amp_y 单位：像素
_MOTION = {
    "torso":  {"pivot": "bottom", "amp_rot": 0.8, "amp_x": 0.0, "amp_y": -2.2, "delay": 0.00},
    "head":   {"pivot": "bottom", "amp_rot": 0.9, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.10},
    "arm_l":  {"pivot": "top",    "amp_rot": 1.0, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.12},
    "arm_r":  {"pivot": "top",    "amp_rot": -1.0, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.18},
    "prop":   {"pivot": "center", "amp_rot": 0.6, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.22},
    "cape":   {"pivot": "top",    "amp_rot": 1.6, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.20},
    "tabard": {"pivot": "top",    "amp_rot": 1.8, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.20},
    "hair":   {"pivot": "top",    "amp_rot": 1.4, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.20},
    "tail":   {"pivot": "top",    "amp_rot": 1.8, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.24},
    "static": {"pivot": "center", "amp_rot": 0.0, "amp_x": 0.0, "amp_y": 0.0, "delay": 0.0},
}
# 这些层不做骨头，直接静态贴在最底（接地）
_STATIC = {"legs"}


def build_rig(manifest, period=3.6):
    """从 manifest 推一份 rig：骨头（at 是画布绝对坐标）+ 每层挂哪根骨。"""
    w, h = manifest["canvas"]
    fg = [l for l in manifest["layers"] if l["role"] == "foreground"]
    bones = [{"name": "b_root", "parent": "", "at": [round(w / 2.0, 2), round(h * 0.985, 2)],
              "motion": {"amp_rot": 0, "amp_x": 0, "amp_y": 0, "delay": 0}}]
    by_name = {b["name"]: b for b in bones}
    layers = []

    def _base(nm):
        """同一关键字套出来的重名层（tabard / tabard_2）按原类别套支点与动作，骨头名保持唯一。"""
        import re as _re
        return _re.sub(r"_\d+$", "", str(nm or ""))

    def pivot_for(nm, bb):
        nm = _base(nm)
        x0, y0, x1, y1 = bb
        if nm in _STATIC:
            return None
        if nm in ("torso", "body"):
            return round((x0 + x1) / 2.0, 2), round(y1, 2)
        if nm in ("head", "hat"):
            return round((x0 + x1) / 2.0, 2), round(y1, 2)
        if nm in ("arm_l", "arm_r", "cape", "hair", "tail", "tabard"):
            return round((x0 + x1) / 2.0, 2), round(y0, 2)
        return round((x0 + x1) / 2.0, 2), round((y0 + y1) / 2.0, 2)

    torso_bone = None
    # 第一遍：起骨（父骨必须在前面）：躯干 → 双臂 → 其它 → 武器（挂在右臂上）
    def _prio(l):
        nm = _base(l["name"])
        if nm in ("torso", "body"):
            return 0
        if nm in ("arm_l", "arm_r"):
            return 1
        if nm == "prop":
            return 3
        return 2

    ordered = sorted(fg, key=_prio)
    for l in ordered:
        nm = l["name"]
        base = _base(nm)
        if base in _STATIC:
            layers.append({"name": nm, "label": l.get("label", nm), "file": l["file"],
                           "bone": "", "kind": "static"})
            continue
        bb = l.get("bbox") or [0, 0, w, h]
        px, py = pivot_for(base, bb)
        kind = "torso" if base in ("torso", "body") else base
        mo = _MOTION.get(kind)
        if mo is None:
            mo = (_MOTION["cape"] if base in ("cape", "hair", "tail", "tabard") else _MOTION["prop"])
        if base in ("hat",):
            mo = _MOTION["head"]
        bname = "b_" + base
        _bi = 2
        while bname in by_name:
            bname = "b_%s_%d" % (base, _bi)
            _bi += 1
        parent = ""
        if base in ("torso", "body"):
            torso_bone = bname
            parent = "b_root"
        elif base == "prop" and "b_arm_r" in by_name:
            parent = "b_arm_r"          # 右手握着法杖：法杖跟着右臂骨走
        else:
            parent = torso_bone or "b_root"
        bones.append({"name": bname, "parent": parent, "at": [px, py],
                      "motion": {"amp_rot": mo["amp_rot"], "amp_x": mo["amp_x"],
                                 "amp_y": mo["amp_y"], "delay": mo["delay"]}})
        by_name[bname] = bones[-1]
        layers.append({"name": nm, "label": l.get("label", nm), "file": l["file"],
                       "bone": bname, "kind": kind, "pivot": [px, py]})
    rig = {"version": 1, "canvas": [w, h], "period": period,
           "source": manifest.get("source", {}), "model": manifest.get("model", ""),
           "task_id": manifest.get("task_id", ""), "bones": bones, "layers": layers,
           "note": "at/pivot 是画布像素坐标；amp_rot 是度数。改 rig 重新生成工程或直接改 Godot 里的 Bone2D。"}
    return rig


_ACTOR_GD = r'''extends Node2D
## 游绘 · 角色待机控制器（原创）
## 空格 暂停/继续 · R 复位 · ↑/↓ 振幅（0–3，步进 0.2）· ←/→ 速度（0.2–3，步进 0.2）
## 读取同目录 rig_motion.json（period 秒 + 每根骨头的 amp_rot/amp_x/amp_y/delay 相位）

@export var paused: bool = false
@export var speed: float = 1.0
@export var amplitude: float = 1.0
@export var period: float = 3.6

var _t: float = 0.0
var _bones: Array = []
var _base_pos: Dictionary = {}
var _base_rot: Dictionary = {}
var _motion: Dictionary = {}

func _ready() -> void:
	var f := FileAccess.open("res://rig_motion.json", FileAccess.READ)
	if f != null:
		var parsed = JSON.parse_string(f.get_as_text())
		if typeof(parsed) == TYPE_DICTIONARY:
			period = float(parsed.get("period", period))
			var bm = parsed.get("bones", {})
			if typeof(bm) == TYPE_DICTIONARY:
				_motion = bm
	_collect(self)
	for b in _bones:
		_base_pos[b.name] = b.position
		_base_rot[b.name] = b.rotation
	print("YOUHUI_IDLE_READY bones=%d period=%.2f" % [_bones.size(), period])
	set_pose_time(0.0)

func _collect(n: Node) -> void:
	for c in n.get_children():
		if c is Bone2D:
			_bones.append(c)
		_collect(c)

func _process(delta: float) -> void:
	if not paused:
		_t = fposmod(_t + delta * speed, period)
	_apply(_t)

## 把姿态定到周期里的某个时刻（秒）—— 给检查/导出用
func set_pose_time(t: float) -> void:
	_t = fposmod(t, period)
	_apply(_t)

func set_amplitude(a: float) -> void:
	amplitude = clampf(a, 0.0, 3.0)
	_apply(_t)

func _apply(t: float) -> void:
	for b in _bones:
		var m = _motion.get(String(b.name), {})
		var ang := deg_to_rad(float(m.get("amp_rot", 0.0))) * amplitude
		var dx := float(m.get("amp_x", 0.0)) * amplitude
		var dy := float(m.get("amp_y", 0.0)) * amplitude
		var ph: float = TAU * (t / period - float(m.get("delay", 0.0)))
		var s: float = sin(ph)
		b.rotation = float(_base_rot[b.name]) + ang * s
		b.position = (_base_pos[b.name] as Vector2) + Vector2(dx, dy) * s

func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		match event.keycode:
			KEY_SPACE:
				paused = not paused
			KEY_R:
				amplitude = 1.0
				speed = 1.0
				paused = false
				set_pose_time(0.0)
			KEY_UP:
				set_amplitude(amplitude + 0.2)
			KEY_DOWN:
				set_amplitude(amplitude - 0.2)
			KEY_RIGHT:
				speed = clampf(speed + 0.2, 0.2, 3.0)
			KEY_LEFT:
				speed = clampf(speed - 0.2, 0.2, 3.0)
'''


_VERIFY_GD = r'''extends SceneTree
## 无头校验脚本：加载 main.tscn，核对骨骼在周期内的往复运动与「回到初态」。
## 用法：godot --headless --path <project> --script res://verify_idle.gd

func _initialize() -> void:
	var src: PackedScene = load("res://main.tscn")
	if src == null:
		print("VERIFY_FAIL load main.tscn")
		quit(1)
		return
	var actor = src.instantiate()
	root.add_child(actor)
	await process_frame
	actor.paused = true          # 采样时别让 _process 推进时间
	var bones: Array = actor._bones
	var period: float = actor.period
	var samples := [0.0, period * 0.25, period * 0.5, period * 0.75, period]
	var out := {}
	for b in bones:
		out[String(b.name)] = []
	for t in samples:
		actor.set_pose_time(t)
		await process_frame
		for b in bones:
			out[String(b.name)].append([snappedf(b.rotation, 0.00001), snappedf(b.position.x, 0.01), snappedf(b.position.y, 0.01)])
	var moved := 0
	var returned := 0
	var lines := []
	for nm in out:
		var arr = out[nm]
		var maxd := 0.0
		for k in range(arr.size()):
			maxd = max(maxd, abs(float(arr[k][0]) - float(arr[0][0])) + abs(float(arr[k][1]) - float(arr[0][1])) + abs(float(arr[k][2]) - float(arr[0][2])))
		if maxd > 0.0001:
			moved += 1
		var back: bool = abs(float(arr[0][0]) - float(arr[arr.size() - 1][0])) < 0.0001 and abs(float(arr[0][1]) - float(arr[arr.size() - 1][1])) < 0.01 and abs(float(arr[0][2]) - float(arr[arr.size() - 1][2])) < 0.01
		if back:
			returned += 1
		lines.append("%s moved=%.4f back=%s" % [nm, maxd, str(back)])
	print("YOUHUI_IDLE_VERIFY bones=%d moved=%d returned=%d period=%.3f" % [bones.size(), moved, returned, period])
	for ln in lines:
		print("  " + ln)
	quit(0 if (bones.size() > 1 and moved > 0 and returned == bones.size()) else 1)
'''


_PROJECT_GODOT = '''; 游绘 · 角色待机（Godot 4.5）
config_version=5

[application]

config/name="{title}"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.5", "GL Compatibility")

[display]

window/size/viewport_width={w}
window/size/viewport_height={h}
window/size/window_width_override={win_w}
window/size/window_height_override={win_h}
window/stretch/mode="canvas_items"

[rendering]

renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
environment/defaults/default_clear_color=Color(0.12, 0.125, 0.14, 1)
'''


def _fmt(v):
    s = ("%.3f" % float(v)).rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


def build_godot(job_dir, manifest, rig=None, title="游绘 · 角色待机"):
    """在 job_dir/godot 生成可编辑工程。返回 {project, scene, script, rig}. """
    job = Path(job_dir)
    out = job / "godot"
    if out.exists():
        shutil.rmtree(out)
    (out / "layers_png").mkdir(parents=True, exist_ok=True)
    w, h = manifest["canvas"]
    if rig is None:
        rig = build_rig(manifest)
    (job / "rig.json").write_text(json.dumps(rig, ensure_ascii=False, indent=2), encoding="utf-8")
    fg = [l for l in manifest["layers"] if l["role"] == "foreground"]
    by_file = {l["file"]: l for l in fg}
    # rig.layers 的顺序就是 manifest 前景层的顺序
    layer_entries = []
    for lr in rig["layers"]:
        src = job / lr["file"]
        if not src.is_file():
            continue
        dst = out / lr["file"]
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        layer_entries.append(lr)
    # 原始的图层清单也抄一份进工程，方便对照
    shutil.copy2(job / "manifest.json", out / "manifest.json")

    # ---- main.tscn ----
    ext = ['[ext_resource type="Script" path="res://idle_actor.gd" id="1_script"]']
    tids = {}
    for i, lr in enumerate(layer_entries):
        tid = f"2_tex_{i}"
        tids[lr["name"]] = tid
        ext.append(f'[ext_resource type="Texture2D" path="res://{lr["file"]}" id="{tid}"]')
    nodes = ['[node name="IdleRoot" type="Node2D"]', 'script = ExtResource("1_script")']
    # z_index 按 manifest 的层序（从底到顶 1..N）：Godot 是 DFS 画树的，sprite 挂在不同骨骼下
    # 节点的先后不管用 —— 必须显式 z_index，否则躯干会盖住头（踩过）。
    m_order = {l["file"]: int(l.get("index") or 0) for l in manifest["layers"]}
    statics = [l for l in layer_entries if not l.get("bone")]
    if statics:
        nodes += ['', '[node name="Static" type="Node2D" parent="."]']
        for l in statics:
            nodes += ['', f'[node name="{l["name"]}" type="Sprite2D" parent="Static"]',
                      f'texture = ExtResource("{tids[l["name"]]}")', 'centered = false',
                      f'z_index = {m_order.get(l["file"], 0)}']
    nodes += ['', '[node name="Skeleton2D" type="Skeleton2D" parent="."]']
    # rig 里的 at 是画布绝对坐标；Godot 里 Bone2D.position 是相对父骨的局部坐标。
    bone_by_name = {b["name"]: b for b in rig["bones"]}
    node_path = {}
    for b in rig["bones"]:
        nm = b["name"]; pa = b.get("parent") or ""
        node_path[nm] = (node_path[pa] + "/" + nm) if pa else nm

    def _full(nm):
        return "Skeleton2D/" + node_path[nm]

    for b in rig["bones"]:
        nm = b["name"]; pa = b.get("parent") or ""
        at = b["at"]
        if pa:
            p_at = bone_by_name[pa]["at"]
            lx, ly = at[0] - p_at[0], at[1] - p_at[1]
        else:
            lx, ly = at[0], at[1]
        parent_node = _full(pa) if pa else "Skeleton2D"
        nodes += ['', f'[node name="{nm}" type="Bone2D" parent="{parent_node}"]',
                  f'position = Vector2({_fmt(lx)}, {_fmt(ly)})',
                  f'rest = Transform2D(1, 0, 0, 1, {_fmt(lx)}, {_fmt(ly)})',
                  'auto_calculate_length_and_angle = false']
    for l in layer_entries:
        bn = l.get("bone") or ""
        if not bn:
            continue
        pv = l.get("pivot") or bone_by_name[bn]["at"]
        nodes += ['', f'[node name="s_{l["name"]}" type="Sprite2D" parent="{_full(bn)}"]',
                  f'texture = ExtResource("{tids[l["name"]]}")',
                  'centered = false',
                  f'z_index = {m_order.get(l["file"], 0)}',
                  f'position = Vector2({_fmt(-pv[0])}, {_fmt(-pv[1])})']
    tscn = "[gd_scene load_steps=%d format=3]\n\n" % (len(ext) + 1) + "\n".join(ext) + "\n\n" + "\n".join(nodes) + "\n"
    (out / "main.tscn").write_text(tscn, encoding="utf-8")
    (out / "idle_actor.gd").write_text(_ACTOR_GD, encoding="utf-8")
    (out / "verify_idle.gd").write_text(_VERIFY_GD, encoding="utf-8")

    motion = {"period": rig.get("period", 3.6), "bones": {}}
    for b in rig["bones"]:
        if b.get("parent") or b.get("motion", {}).get("amp_rot"):
            motion["bones"][b["name"]] = b.get("motion", {})
    (out / "rig_motion.json").write_text(json.dumps(motion, ensure_ascii=False, indent=2), encoding="utf-8")
    win_w = max(240, min(w, 420))
    win_h = int(win_w * h / float(w))
    (out / "project.godot").write_text(
        _PROJECT_GODOT.format(title=title, w=int(w), h=int(h), win_w=int(win_w), win_h=int(win_h)),
        encoding="utf-8")
    return {"project": str(out / "project.godot"), "dir": str(out), "scene": str(out / "main.tscn"),
            "script": str(out / "idle_actor.gd"), "rig": str(job / "rig.json")}
