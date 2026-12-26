export const COMMON_ZONES: Record<string, string> = {
  'Asia/Shanghai': '中国上海', 'Asia/Hong_Kong': '香港', 'Asia/Taipei': '台北', 'Asia/Tokyo': '东京', 'Asia/Seoul': '首尔', 'Asia/Singapore': '新加坡',
  'Asia/Bangkok': '曼谷', 'Asia/Dubai': '迪拜', 'Europe/London': '伦敦', 'Europe/Paris': '巴黎', 'Europe/Berlin': '柏林', 'Europe/Moscow': '莫斯科',
  'America/New_York': '纽约', 'America/Chicago': '芝加哥', 'America/Denver': '丹佛', 'America/Los_Angeles': '洛杉矶', 'Australia/Sydney': '悉尼', 'Pacific/Auckland': '奥克兰',
}
export const zoneName = (id: string): string => COMMON_ZONES[id] ?? id
