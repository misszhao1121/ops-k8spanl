// Package audit 实现审计日志与变更审批单存储。
//
// 与 Node 版 audit.js 行为一致：
//   - 事件存 audit-log.json（最多 5000 条，新事件在前）
//   - 变更单存 change-plans.json
package audit

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Event 是一条审计事件。
type Event struct {
	ID         string `json:"id"`
	Time       string `json:"time"`
	Actor      string `json:"actor"`
	ActorName  string `json:"actorName"`
	IP         string `json:"ip"`
	Action     string `json:"action"`
	Category   string `json:"category"`
	Target     string `json:"target"`
	TargetKind string `json:"targetKind"`
	Namespace  string `json:"namespace"`
	ClusterID  string `json:"clusterId"`
	Result     string `json:"result"`
	Message    string `json:"message"`
	Detail     string `json:"detail"`
	Changes    []any  `json:"changes"`
}

// Plan 是一个变更审批单。
type Plan struct {
	ID            string         `json:"id"`
	Title         string         `json:"title"`
	Action        string         `json:"action"`
	Target        string         `json:"target"`
	TargetKind    string         `json:"targetKind"`
	Namespace     string         `json:"namespace"`
	ClusterID     string         `json:"clusterId"`
	CreatedBy     string         `json:"createdBy"`
	CreatedByName string         `json:"createdByName"`
	CreatedAt     string         `json:"createdAt"`
	Status        string         `json:"status"`
	Payload       map[string]any `json:"payload"`
	Snapshot      any            `json:"snapshot"`
	Diff          string         `json:"diff"`
	Risk          string         `json:"risk"`
	ApprovedBy    string         `json:"approvedBy"`
	ApprovedAt    string         `json:"approvedAt"`
	RejectedBy    string         `json:"rejectedBy"`
	RejectedAt    string         `json:"rejectedAt"`
	Reason        string         `json:"reason"`
	ExecutedAt    string         `json:"executedAt"`
	Error         string         `json:"error"`
}

// RiskyActions 是需要审批的高风险变更类型。
var RiskyActions = map[string]string{
	"delete":           "删除资源",
	"scale":            "调整副本数",
	"restart":          "重启工作负载",
	"drain":            "驱逐节点",
	"delete-namespace": "删除命名空间",
	"rollback":         "回滚发布",
	"scale-node":       "调整节点规格",
	"rotate-secret":    "轮换密钥",
}

// Store 管理审计与变更单。
type Store struct {
	mu        sync.Mutex
	auditFile string
	planFile  string
	// events 缓存审计事件，避免每次写入都全量读文件再全量写回。
	// nil 表示尚未从磁盘加载（首次使用时加载）。
	events []Event
	// eventsDirty 标记缓存是否有未落盘的变更。
	eventsDirty bool
}

// NewStore 创建审计存储。
func NewStore(dataDir string) *Store {
	return &Store{
		auditFile: filepath.Join(dataDir, "audit-log.json"),
		planFile:  filepath.Join(dataDir, "change-plans.json"),
	}
}

func (s *Store) readEvents() []Event {
	if s.events != nil {
		return s.events
	}
	raw, err := os.ReadFile(s.auditFile)
	if err != nil {
		s.events = []Event{}
		return s.events
	}
	var doc struct {
		Events []Event `json:"events"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		s.events = []Event{}
		return s.events
	}
	if doc.Events == nil {
		s.events = []Event{}
		return s.events
	}
	s.events = doc.Events
	return s.events
}

func (s *Store) writeEvents(events []Event) {
	if len(events) > 5000 {
		events = events[:5000]
	}
	s.events = events
	b, err := json.MarshalIndent(map[string]any{"events": events}, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.auditFile), 0o755)
	_ = os.WriteFile(s.auditFile, b, 0o644)
}

// Flush 把缓存中的审计事件落盘（供定时落盘与退出前调用）。
func (s *Store) Flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.eventsDirty {
		return
	}
	s.writeEvents(s.events)
	s.eventsDirty = false
}

// StartAutoFlush 启动后台定期落盘器。
//
// 审计写入改为内存 O(1) 后，需要后台协程把变更落盘，
// 兼顾写入性能与持久化及时性（默认 3 秒一次）。
func (s *Store) StartAutoFlush(interval time.Duration, stop <-chan struct{}) {
	if interval <= 0 {
		interval = 3 * time.Second
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				s.Flush()
				return
			case <-ticker.C:
				s.Flush()
			}
		}
	}()
}

func (s *Store) readPlans() []Plan {
	raw, err := os.ReadFile(s.planFile)
	if err != nil {
		return []Plan{}
	}
	var doc struct {
		Plans []Plan `json:"plans"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return []Plan{}
	}
	if doc.Plans == nil {
		return []Plan{}
	}
	return doc.Plans
}

func (s *Store) writePlans(plans []Plan) {
	b, err := json.MarshalIndent(map[string]any{"plans": plans}, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.planFile), 0o755)
	_ = os.WriteFile(s.planFile, b, 0o644)
}

// Record 记录一条审计事件。
func (s *Store) Record(e Event) Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e.ID == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		e.ID = "evt_" + hex.EncodeToString(b)
	}
	if e.Time == "" {
		e.Time = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	}
	if e.Actor == "" {
		e.Actor = "admin"
	}
	if e.Category == "" {
		e.Category = "platform"
	}
	if e.Result == "" {
		e.Result = "success"
	}
	if e.Changes == nil {
		e.Changes = []any{}
	}
	events := s.readEvents()
	// 内存追加 + 标记待落盘，由后台落盘器批量写盘。
	// 相比每次「读全文件 + 写全文件」，写入降为 O(1)。
	s.events = append([]Event{e}, events...)
	s.eventsDirty = true
	return e
}

// ListFilter 是审计查询条件。
type ListFilter struct {
	Actor    string
	Action   string
	Category string
	Result   string
	Q        string
	From     string
	To       string
	Limit    int
}

// List 查询审计事件。
func (s *Store) List(f ListFilter) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	events := s.readEvents()
	if f.Actor != "" {
		events = filterEvents(events, func(e Event) bool { return e.Actor == f.Actor })
	}
	if f.Action != "" {
		events = filterEvents(events, func(e Event) bool { return e.Action == f.Action })
	}
	if f.Category != "" {
		events = filterEvents(events, func(e Event) bool { return e.Category == f.Category })
	}
	if f.Result != "" {
		events = filterEvents(events, func(e Event) bool { return e.Result == f.Result })
	}
	if f.Q != "" {
		kw := strings.ToLower(f.Q)
		events = filterEvents(events, func(e Event) bool {
			blob := strings.ToLower(e.Actor + " " + e.ActorName + " " + e.Action + " " + e.Target + " " + e.Message + " " + e.Namespace)
			return strings.Contains(blob, kw)
		})
	}
	if f.From != "" {
		if t, err := time.Parse(time.RFC3339, f.From); err == nil {
			events = filterEvents(events, func(e Event) bool {
				et, err2 := time.Parse(time.RFC3339, e.Time)
				return err2 == nil && !et.Before(t)
			})
		}
	}
	if f.To != "" {
		if t, err := time.Parse(time.RFC3339, f.To); err == nil {
			events = filterEvents(events, func(e Event) bool {
				et, err2 := time.Parse(time.RFC3339, e.Time)
				return err2 == nil && !et.After(t)
			})
		}
	}
	limit := f.Limit
	if limit <= 0 {
		limit = 200
	}
	if limit > 1000 {
		limit = 1000
	}
	if len(events) > limit {
		events = events[:limit]
	}
	return map[string]any{"total": len(events), "events": events}
}

func filterEvents(in []Event, keep func(Event) bool) []Event {
	out := make([]Event, 0, len(in))
	for _, e := range in {
		if keep(e) {
			out = append(out, e)
		}
	}
	return out
}

// Stats 汇总审计统计。
func (s *Store) Stats() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	events := s.readEvents()
	byAction := map[string]int{}
	byActor := map[string]int{}
	byCategory := map[string]int{}
	byResult := map[string]int{"success": 0, "failed": 0}
	for _, e := range events {
		byAction[e.Action]++
		byActor[e.Actor]++
		if e.Category != "" {
			byCategory[e.Category]++
		}
		byResult[e.Result]++
	}
	return map[string]any{
		"total": len(events), "byAction": byAction, "byActor": byActor,
		"byCategory": byCategory, "byResult": byResult,
	}
}

// ExportText 导出审计日志为制表符分隔文本。
func (s *Store) ExportText(limit int) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	events := s.readEvents()
	if limit <= 0 {
		limit = 1000
	}
	if len(events) > limit {
		events = events[:limit]
	}
	head := "时间\t操作人\t动作\t对象\t命名空间\t结果\t说明"
	rows := []string{head}
	for _, e := range events {
		name := e.ActorName
		if name == "" {
			name = e.Actor
		}
		msg := strings.ReplaceAll(e.Message, "\t", " ")
		rows = append(rows, strings.Join([]string{e.Time, name, e.Action, e.Target, e.Namespace, e.Result, msg}, "\t"))
	}
	return strings.Join(rows, "\n")
}

// CreatePlan 创建变更审批单。
func (s *Store) CreatePlan(p Plan) Plan {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.ID == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		p.ID = "plan_" + hex.EncodeToString(b)
	}
	if p.Title == "" {
		p.Title = "变更计划"
	}
	if p.CreatedBy == "" {
		p.CreatedBy = "admin"
	}
	p.CreatedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if p.Status == "" {
		p.Status = "pending"
	}
	if p.Payload == nil {
		p.Payload = map[string]any{}
	}
	if p.Risk == "" {
		p.Risk = "normal"
	}
	plans := s.readPlans()
	plans = append([]Plan{p}, plans...)
	s.writePlans(plans)
	return p
}

// ListPlans 列出变更单（可按状态过滤）。
func (s *Store) ListPlans(status string) []Plan {
	s.mu.Lock()
	defer s.mu.Unlock()
	plans := s.readPlans()
	if status == "" {
		return plans
	}
	out := []Plan{}
	for _, p := range plans {
		if p.Status == status {
			out = append(out, p)
		}
	}
	return out
}

// FindPlan 按 ID 查找变更单。
func (s *Store) FindPlan(id string) *Plan {
	s.mu.Lock()
	defer s.mu.Unlock()
	plans := s.readPlans()
	for i := range plans {
		if plans[i].ID == id {
			p := plans[i]
			return &p
		}
	}
	return nil
}

// UpdatePlan 更新变更单。
func (s *Store) UpdatePlan(id string, patch map[string]any) *Plan {
	s.mu.Lock()
	defer s.mu.Unlock()
	plans := s.readPlans()
	for i := range plans {
		if plans[i].ID != id {
			continue
		}
		b, _ := json.Marshal(patch)
		_ = json.Unmarshal(b, &plans[i])
		s.writePlans(plans)
		p := plans[i]
		return &p
	}
	return nil
}

// RemovePlan 删除变更单。
func (s *Store) RemovePlan(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	plans := s.readPlans()
	out := make([]Plan, 0, len(plans))
	changed := false
	for _, p := range plans {
		if p.ID == id {
			changed = true
			continue
		}
		out = append(out, p)
	}
	s.writePlans(out)
	return changed
}

// SortActions 返回按字母序排列的高风险动作键（便于输出稳定）。
func SortActions() []string {
	keys := make([]string, 0, len(RiskyActions))
	for k := range RiskyActions {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
