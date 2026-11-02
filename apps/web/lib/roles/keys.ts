// Query keys of the role screens. One prefix, ['roles'], so invalidating it refreshes every role
// query at once: the list page, one role, and the role picker of the staff screens.
export const ROLES_KEY = ['roles'] as const;
export const roleKey = (id: string) => ['roles', 'detail', id] as const;
