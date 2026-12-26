import { defineModule } from '@directus/extensions-sdk';
import ModuleComponent from './module.vue';
import { isAdministrator, type UserLike } from './admin';

export default defineModule({
	id: 'relation-inspector',
	name: 'ตรวจ relation',
	icon: 'account_tree',
	routes: [
		{
			path: '',
			component: ModuleComponent,
		},
	],
	preRegisterCheck(user) {
		if (!user) return false;
		const typed = user as UserLike;
		if (isAdministrator(typed)) return true;
		// Directus บางรุ่นส่ง role เป็นรหัสอย่างเดียว ให้ลงทะเบียนไว้ แล้วกันสิทธิ์ในหน้าอีกชั้น
		return typeof typed.role === 'string';
	},
});
