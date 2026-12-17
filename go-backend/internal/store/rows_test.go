package store

import (
	"testing"
)

func TestDecodeJSONCell(t *testing.T) {
	// 正常 JSON 字符串 → 对象/数组
	if v := decodeJSONCell(`["生产","标准"]`); v == nil {
		t.Error("数组解码失败")
	} else if arr, ok := v.([]any); !ok || len(arr) != 2 {
		t.Errorf("数组解码 = %#v", v)
	}
	if v := decodeJSONCell(`{"cpu":80}`); v == nil {
		t.Error("对象解码失败")
	} else if m, ok := v.(map[string]any); !ok || m["cpu"] != float64(80) {
		t.Errorf("对象解码 = %#v", v)
	}
	// 空串 → nil
	if v := decodeJSONCell(""); v != nil {
		t.Errorf("空串应返回 nil，得到 %#v", v)
	}
	// 非法 JSON → nil（与 Node 版 try/catch → null 一致）
	if v := decodeJSONCell("not-json"); v != nil {
		t.Errorf("非法 JSON 应返回 nil，得到 %#v", v)
	}
	// 已是对象 → 原样返回
	in := map[string]any{"a": 1}
	if v := decodeJSONCell(in); v == nil {
		t.Error("对象应原样返回")
	}
}

func TestDecodeRowByTable(t *testing.T) {
	// servers 表的 tags/collect 是 json 列，demo 是 bool 列
	row := Row{
		"id": "s1", "tags": `["生产"]`, "collect": `{"mode":"ssh"}`, "demo": float64(1),
	}
	out := decodeRowByTable("servers", row)
	if arr, ok := out["tags"].([]any); !ok || len(arr) != 1 {
		t.Errorf("tags 应解码为数组，实际 %#v", out["tags"])
	}
	if m, ok := out["collect"].(map[string]any); !ok || m["mode"] != "ssh" {
		t.Errorf("collect 应解码为对象，实际 %#v", out["collect"])
	}
	if b, ok := out["demo"].(bool); !ok || !b {
		t.Errorf("demo 应解码为 bool true，实际 %#v", out["demo"])
	}
}

func TestDecodeRowByTableUnknown(t *testing.T) {
	row := Row{"x": "y"}
	out := decodeRowByTable("no_such_table", row)
	if out["x"] != "y" {
		t.Errorf("未知表应原样返回，实际 %#v", out)
	}
}

// TestJSONColumnIdempotent 回归：同一份数据经过多轮「解码 → 编码」不应改变。
func TestJSONColumnIdempotent(t *testing.T) {
	row := Row{"tags": `["nginx","重启"]`, "demo": float64(1)}
	for i := 0; i < 5; i++ {
		row = decodeRowByTable("servers", row)
		// 模拟写回前（解码后）必须是正确的数组
		if arr, ok := row["tags"].([]any); !ok || len(arr) != 2 || arr[0] != "nginx" {
			t.Fatalf("第 %d 轮 tags 损坏: %#v", i, row["tags"])
		}
		// 模拟写库：valueForCell(json) → 得到 JSON 文本
		row["tags"] = valueForCell("json", row["tags"])
	}
	// 写库后的文本应能被解析回原值（一轮 decode 即可）
	row = decodeRowByTable("servers", row)
	if arr, ok := row["tags"].([]any); !ok || len(arr) != 2 || arr[0] != "nginx" {
		t.Errorf("多轮后 tags 应保持原值，实际 %#v", row["tags"])
	}
}
