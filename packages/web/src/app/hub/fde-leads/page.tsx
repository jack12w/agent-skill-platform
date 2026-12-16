import { redirect } from 'next/navigation';

// 已合并进 /hub/customers（页内 Tab：FDE 预约 / CES 客户用量）。旧地址保留跳转，避免书签 404。
export default function HubFdeLeadsRedirect() {
  redirect('/hub/customers?tab=fde');
}
