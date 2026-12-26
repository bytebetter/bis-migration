type RoleLike = {
	admin_access?: boolean | null;
	name?: string | null;
	role_name_code?: string | null;
};

export type UserLike = {
	admin_access?: boolean | null;
	role?: string | RoleLike | null;
};

function roleOf(user: UserLike | null | undefined): RoleLike | null {
	if (!user?.role || typeof user.role === 'string') return null;
	return user.role;
}

export function isAdministrator(user: UserLike | null | undefined): boolean {
	if (!user) return false;
	if (user.admin_access === true) return true;
	const role = roleOf(user);
	if (!role) return false;
	if (role.role_name_code === 'super_admin') return true;
	if (role.admin_access === true) return true;
	return role.name === 'Administrator';
}
