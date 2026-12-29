import { menuLink } from './menuLink';

export default {
  id: 'overview',
  title: '数据概览',
  type: 'group',
  children: [
    menuLink('dashboard', 'dashboard', '/panel/dashboard', 'solar:widget-2-bold-duotone'),
    menuLink('analytics', 'analytics', '/panel/analytics', 'solar:chart-2-bold-duotone', { isAdmin: true })
  ]
};
