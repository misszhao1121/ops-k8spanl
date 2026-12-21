package registry

// harbor.go — Harbor REST API（/api/v2.0）客户端方法。
//
// 背景：部分 Harbor 账号（如 pull-only 机器人）没有 Registry v2 的 catalog
// 权限（/v2/_catalog 返回 401），但 Harbor 自己的 REST API 对已登录账号开放，
// 可以列出项目、项目下的仓库、仓库的制品（标签/大小/平台/推送时间）。
//
// 因此「镜像浏览」改为 Harbor 式分级浏览：项目 → 仓库 → 标签（制品）。
// 非 Harbor 仓库（Registry v2 通用）继续走 /v2/_catalog 回退。

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// harborGet 调用 Harbor REST API（Basic 认证），返回响应体与 X-Total-Count。
func (c *Client) harborGet(pathWithQuery string) ([]byte, int, error) {
	if c.base == nil {
		return nil, 0, fmt.Errorf("仓库地址无效")
	}
	// 直接拼接完整 URL（pathWithQuery 已做 URL 编码，不能再被 url.URL 二次转义，
	// 例如仓库名里的 %2F 必须保留）
	full := strings.TrimRight(c.base.Scheme+"://"+c.base.Host+c.base.Path, "/") + pathWithQuery
	req, err := http.NewRequest(http.MethodGet, full, nil)
	if err != nil {
		return nil, 0, err
	}
	if c.conn.Username != "" {
		req.SetBasicAuth(c.conn.Username, c.conn.Password)
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode >= 400 {
		msg := strings.TrimSpace(string(body))
		if len(msg) > 200 {
			msg = msg[:200]
		}
		return body, resp.StatusCode, &Error{Status: resp.StatusCode,
			Message: fmt.Sprintf("Harbor API %d：%s", resp.StatusCode, msg)}
	}
	total := 0
	if h := resp.Header.Get("X-Total-Count"); h != "" {
		if n, err := strconv.Atoi(h); err == nil {
			total = n
		}
	}
	return body, total, nil
}

// HarborProjects 列出 Harbor 项目。
//
// 返回列表项：name / projectId / repoCount / public / creationTime / updateTime。
func (c *Client) HarborProjects(page, pageSize int) ([]map[string]any, int, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 100
	}
	q := fmt.Sprintf("/api/v2.0/projects?page=%d&page_size=%d", page, pageSize)
	body, total, err := c.harborGet(q)
	if err != nil {
		return nil, 0, err
	}
	var arr []map[string]any
	if err := json.Unmarshal(body, &arr); err != nil {
		return nil, 0, fmt.Errorf("Harbor 项目列表解析失败：%v", err)
	}
	out := make([]map[string]any, 0, len(arr))
	for _, p := range arr {
		pub := false
		if md, ok := p["metadata"].(map[string]any); ok {
			pub = fmt.Sprint(md["public"]) == "true"
		}
		out = append(out, map[string]any{
			"name":         fmt.Sprint(p["name"]),
			"projectId":    p["project_id"],
			"repoCount":    p["repo_count"],
			"public":       pub,
			"creationTime": fmt.Sprint(p["creation_time"]),
			"updateTime":   fmt.Sprint(p["update_time"]),
		})
	}
	if total == 0 {
		total = len(out)
	}
	return out, total, nil
}

// HarborRepos 列出 Harbor 项目下的仓库。
//
// Harbor 返回的 name 是完整路径（含项目前缀，如 ai/exam-system-api），
// 这里拆出 repoPath（去掉项目前缀，用于 artifacts 接口）与 fullName。
func (c *Client) HarborRepos(project string, page, pageSize int) ([]map[string]any, int, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 100
	}
	q := fmt.Sprintf("/api/v2.0/projects/%s/repositories?page=%d&page_size=%d&sort=-update_time",
		url.PathEscape(project), page, pageSize)
	body, total, err := c.harborGet(q)
	if err != nil {
		return nil, 0, err
	}
	var arr []map[string]any
	if err := json.Unmarshal(body, &arr); err != nil {
		return nil, 0, fmt.Errorf("Harbor 仓库列表解析失败：%v", err)
	}
	prefix := project + "/"
	out := make([]map[string]any, 0, len(arr))
	for _, r := range arr {
		full := fmt.Sprint(r["name"])
		repoPath := strings.TrimPrefix(full, prefix)
		if repoPath == "" {
			repoPath = full
		}
		out = append(out, map[string]any{
			"name":          repoPath,      // 项目内路径（如 exam-system-api 或 project-zot/zot）
			"fullName":      full,          // 完整仓库名（含项目前缀，用于 /v2/ 拉取）
			"project":       project,
			"artifactCount": r["artifact_count"],
			"pullCount":     r["pull_count"],
			"updateTime":    fmt.Sprint(r["update_time"]),
			"creationTime":  fmt.Sprint(r["creation_time"]),
		})
	}
	if total == 0 {
		total = len(out)
	}
	return out, total, nil
}

// HarborArtifacts 列出 Harbor 仓库的制品（含标签、大小、平台、推送时间）。
//
// repoPath 是项目内路径（不含项目前缀），如 exam-system-api 或 project-zot/zot。
// 返回每个制品一条：digest / size / pushTime / mediaType / tags / platforms。
func (c *Client) HarborArtifacts(project, repoPath string, page, pageSize int) ([]map[string]any, int, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 100
	}
	enc := url.PathEscape(repoPath)
	q := fmt.Sprintf("/api/v2.0/projects/%s/repositories/%s/artifacts?with_tag=true&page=%d&page_size=%d",
		url.PathEscape(project), enc, page, pageSize)
	body, total, err := c.harborGet(q)
	if err != nil {
		return nil, 0, err
	}
	var arr []map[string]any
	if err := json.Unmarshal(body, &arr); err != nil {
		return nil, 0, fmt.Errorf("Harbor 制品列表解析失败：%v", err)
	}
	out := make([]map[string]any, 0, len(arr))
	for _, a := range arr {
		tags := []string{}
		if ta, ok := a["tags"].([]any); ok {
			for _, t := range ta {
				if tm, ok := t.(map[string]any); ok {
					if n := fmt.Sprint(tm["name"]); n != "" && n != "<nil>" {
						tags = append(tags, n)
					}
				}
			}
		}
		platforms := []string{}
		if refs, ok := a["references"].([]any); ok {
			for _, ref := range refs {
				rm, ok := ref.(map[string]any)
				if !ok {
					continue
				}
				pm, _ := rm["platform"].(map[string]any)
				if pm == nil {
					continue
				}
				osName := fmt.Sprint(pm["os"])
				arch := fmt.Sprint(pm["architecture"])
				variant := ""
				if v, ok := pm["variant"]; ok && v != nil {
					variant = fmt.Sprint(v)
				}
				plat := osName + "/" + arch
				if variant != "" && variant != "<nil>" {
					plat += "/" + variant
				}
				platforms = append(platforms, plat)
			}
		}
		mediaType := fmt.Sprint(a["manifest_media_type"])
		if mediaType == "" || mediaType == "<nil>" {
			mediaType = fmt.Sprint(a["media_type"])
		}
		out = append(out, map[string]any{
			"digest":    fmt.Sprint(a["digest"]),
			"size":      a["size"],
			"pushTime":  fmt.Sprint(a["push_time"]),
			"mediaType": mediaType,
			"tags":      tags,
			"platforms": platforms,
		})
	}
	if total == 0 {
		total = len(out)
	}
	return out, total, nil
}

// HarborPing 检测目标是否为 Harbor（/api/v2.0/ping 返回 Pong）。
func (c *Client) HarborPing() bool {
	_, status, err := c.harborGet("/api/v2.0/ping")
	if err != nil {
		return false
	}
	return status == 200
}