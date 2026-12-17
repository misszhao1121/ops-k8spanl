package rbac

// FindRole 按 ID 查找角色。
func (s *Store) FindRole(id string) *Role {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.Roles {
		if s.Roles[i].ID == id {
			r := s.Roles[i]
			return &r
		}
	}
	return nil
}
