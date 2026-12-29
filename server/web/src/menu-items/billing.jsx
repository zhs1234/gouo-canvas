import { menuLink } from './menuLink';

export default {
  id: 'finance',
  title: '财务与记录',
  type: 'group',
  children: [
    menuLink('payment', '支付', '/panel/payment', 'solar:wallet-money-bold-duotone', { isAdmin: true }),
    menuLink('redemption', '兑换', '/panel/redemption', 'solar:dollar-minimalistic-bold-duotone', { isAdmin: true, isRoot: true }),
    menuLink('invoice', '月度账单', '/panel/invoice', 'solar:dollar-minimalistic-bold-duotone'),
    menuLink('log', '日志', '/panel/log', 'solar:document-text-bold-duotone')
  ]
};
