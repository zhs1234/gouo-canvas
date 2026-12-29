import { Icon } from '@iconify/react';

export function menuLink(id, title, url, icon, access = {}) {
  return { id, title, url, type: 'item', icon: () => <Icon width={20} icon={icon} />, breadcrumbs: false, ...access };
}
