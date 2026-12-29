import { menuLink } from './menuLink';

export default {
  id: 'advanced',
  title: '高级设置',
  type: 'group',
  defaultCollapsed: true,
  children: [
    menuLink('model_price', '可用模型', '/panel/model_price', 'solar:box-minimalistic-bold-duotone'),
    menuLink('pricing', '模型价格', '/panel/pricing', 'solar:document-bold-duotone', { isAdmin: true }),
    menuLink('model_ownedby', '模型归属', '/panel/model_ownedby', 'mingcute:ai-fill', { isAdmin: true }),
    menuLink('model_info', '模型详情', '/panel/model_info', 'solar:info-circle-bold-duotone', { isAdmin: true }),
    menuLink('user_group', '用户分组', '/panel/user_group', 'solar:users-group-rounded-bold-duotone', { isAdmin: true }),
    menuLink('multi_user_stats', 'multi_user_stats', '/panel/multi_user_stats', 'solar:checklist-minimalistic-bold-duotone', { isAdmin: true }),
    menuLink('token', '令牌', '/panel/token', 'solar:key-bold-duotone'),
    menuLink('midjourney', 'Midjourney', '/panel/midjourney', 'tabler:photo-ai'),
    menuLink('task', '异步任务', '/panel/task', 'solar:checklist-minimalistic-bold-duotone'),
    menuLink('systemInfo', 'systemInfo', '/panel/system_info', 'solar:code-scan-bold', { isAdmin: true }),
    menuLink('setting', '设置', '/panel/setting', 'solar:settings-bold-duotone', { isAdmin: true }),
    menuLink('profile', '个人设置', '/panel/profile', 'solar:user-id-bold-duotone')
  ]
};
