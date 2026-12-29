import { menuLink } from './menuLink';

export default {
  id: 'operations',
  title: '光构运营',
  type: 'group',
  children: [
    menuLink('user', '用户', '/panel/user', 'solar:user-bold-duotone', { isAdmin: true }),
    menuLink('gouo_models', '光构模型', '/panel/gouo_models', 'mingcute:ai-fill', { isAdmin: true }),
    menuLink('channel', '渠道', '/panel/channel', 'ph:open-ai-logo-duotone', { isAdmin: true }),
    menuLink('gouo_billing', '图片账务', '/panel/gouo_billing', 'solar:document-bold-duotone', { isAdmin: true }),
    menuLink('gouo_storage', '光构存储', '/panel/gouo_storage', 'solar:cloud-storage-bold-duotone', { isAdmin: true }),
    menuLink('gouo_settings', '光构设置', '/panel/gouo_settings', 'solar:settings-bold-duotone', { isAdmin: true })
  ]
};
