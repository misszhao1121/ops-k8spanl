package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

// EphemeralContainer 注入调试容器（K8s 1.23+）。
func (m *Client) InjectEphemeral(cluster Cluster, namespace, pod, image, name string, command, target []string, stdin, tty bool) (map[string]any, error) {
	if namespace == "" {
		namespace = "default"
	}
	if pod == "" {
		return nil, fmt.Errorf("缺少 Pod 名称")
	}
	image = strings.TrimSpace(image)
	if image == "" {
		return nil, fmt.Errorf("请填写调试镜像")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = "debugger"
	}
	if !regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`).MatchString(name) {
		return nil, fmt.Errorf("调试容器名称不合法")
	}
	if len(command) == 0 {
		command = []string{"/bin/sh"}
	}

	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 确认 Pod 存在并读取已有 ephemeralContainers
	podObj, err := cs.CoreV1().Pods(namespace).Get(ctx, pod, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("容器组不存在或无权访问")
	}
	for _, c := range podObj.Spec.EphemeralContainers {
		if c.Name == name {
			return nil, fmt.Errorf("容器组中已有同名调试容器「%s」", name)
		}
	}

	eph := map[string]any{
		"name": name, "image": image,
	}
	if len(target) > 0 {
		eph["targetContainerName"] = target[0]
	}
	if stdin {
		eph["stdin"] = true
		eph["stdinOnce"] = false
	}
	if tty {
		eph["tty"] = true
	}
	eph["command"] = command
	patchBytes, _ := json.Marshal(map[string]any{
		"spec": map[string]any{"ephemeralContainers": []any{eph}},
	})

	// 通过 ephemeralcontainers 子资源 PATCH
	result := cs.CoreV1().RESTClient().Patch(types.StrategicMergePatchType).
		Resource("pods").
		Name(pod).
		Namespace(namespace).
		SubResource("ephemeralcontainers").
		Body(patchBytes).
		Do(ctx)
	if err := result.Error(); err != nil {
		return nil, fmt.Errorf("注入调试容器失败：%v", err)
	}
	raw, _ := result.Raw()
	out := map[string]any{}
	_ = json.Unmarshal(raw, &out)
	return map[string]any{"ok": true, "container": eph, "object": out}, nil
}

// ListEphemeral 列出 Pod 的调试容器及状态。
func (m *Client) ListEphemeral(cluster Cluster, namespace, pod string) (map[string]any, error) {
	if namespace == "" {
		namespace = "default"
	}
	if pod == "" {
		return nil, fmt.Errorf("缺少 Pod 名称")
	}
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	podObj, err := cs.CoreV1().Pods(namespace).Get(ctx, pod, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("读取调试容器失败：%v", err)
	}
	statuses := map[string]map[string]any{}
	for _, s := range podObj.Status.EphemeralContainerStatuses {
		st := map[string]any{"ready": s.Ready}
		switch {
		case s.State.Running != nil:
			st["state"] = "Running"
			st["startedAt"] = s.State.Running.StartedAt.Time.Format(time.RFC3339)
		case s.State.Waiting != nil:
			st["state"] = s.State.Waiting.Reason
			st["stateMessage"] = trimStr(s.State.Waiting.Message, 200)
		case s.State.Terminated != nil:
			st["state"] = s.State.Terminated.Reason
			st["stateMessage"] = trimStr(s.State.Terminated.Message, 200)
		default:
			st["state"] = "Unknown"
		}
		statuses[s.Name] = st
	}
	containers := []map[string]any{}
	for _, c := range podObj.Spec.EphemeralContainers {
		st := statuses[c.Name]
		if st == nil {
			st = map[string]any{"state": "Unknown", "ready": false}
		}
		target := ""
		if c.TargetContainerName != "" {
			target = c.TargetContainerName
		}
		containers = append(containers, map[string]any{
			"name": c.Name, "image": c.Image, "target": target,
			"command": c.Command, "state": st["state"],
			"stateMessage": fmt.Sprint(st["stateMessage"]),
			"ready":        st["ready"], "startedAt": fmt.Sprint(st["startedAt"]),
		})
	}
	return map[string]any{"containers": containers}, nil
}
