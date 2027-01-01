import { useLayoutEffect } from 'react'
import { create } from 'zustand'
import { useApp, type Prefs } from '../store'

// 每行依次为画布、次背景、正文、次文字、分隔线、强调色、浮层、导航背景、导航文字。
export const themes: Record<string, [string,string,string,string]> = {
 '默认':['default','暖灰留白 · 轻量分隔',
  'ffffff f8f8f7 37352f 706f6b ebebea 216fc3 ffffff f8f8f7 37352f',
  '191919 202020 e8e8e6 a5a5a3 323231 68abf4 232323 202020 e8e8e6'],
 'GitHub':['github','墨灰细线 · 绿色按钮',
  'ffffff f6f8fa 1f2328 59636e d1d9e0 0969da ffffff f6f8fa 1f2328',
  '0d1117 151b23 f0f6fc 9198a1 3d444d 4493f8 151b23 010409 f0f6fc'],
 '德古拉':['dracula','紫红选中 · 薄荷时标',
  'faf8ff ece9f6 302b41 675d7c dcd6ed 7542ae ffffff 282a36 f8f8f2',
  '282a36 343746 f8f8f2 bbbad3 45495c bd93f9 303341 20222d f8f8f2'],
 '蓝晶石':['topaz','水蓝渐层 · 晶面分组',
  'f1f7ff e1efff 203654 486482 ccdef4 1664bc ffffff d6eaff 173a65',
  '171f31 212f47 e3efff a3bbd9 364967 84c5ff 23334b 152741 e0efff'],
 '浮岛':['border','细描边 · 柔和阴影',
  'eef0f5 e6e8f1 262834 5d6272 d4d8e4 3d56af ffffff ffffff 262834',
  '101217 1e2330 edf1ff aab4c9 343a4a 93acff 191d27 191d27 edf1ff'],
 '暮光':['encore','紫暮渐变 · 弧光侧栏',
  'f8f6fc eae4f4 332943 695777 dfd5ee 82427c fffeff 462752 fcf4ff',
  '1c162a 2e223e f9edff c8b4d9 483552 f0a9d5 2a203a 221631 fbefff'],
 '新芽':['sprout','松绿侧栏 · 叶片色卡',
  'f4f8f1 e5efe5 1b382f 526c5e d4e4d7 157453 fffffc 164c40 f2fff5',
  '10231e 19312a e3f4e8 a2c1b2 29473b 82dfab 19322a 0c1916 d5f1e2'],
 '蜜橘':['orange','珊瑚色顶栏 · 圆形勾选',
  'fffdfa fff1e7 422720 856050 f1ded1 c34717 ffffff ffeddf 602c18',
  '261d19 352721 fceedf d4b09b 503729 ff9562 36251e 371e16 ffe8d7'],
 '香芋':['taro','粉彩分区 · 悬浮卡片',
  'f5f2fc ebe5f8 372e54 6d6386 e4dcf3 7452c3 ffffff e9e0f9 433263',
  '211d31 302b44 f3eaff bbb0d2 423857 c8a6ff 302b43 2d2541 f1e6ff'],
 '奶油手帐':['paper','米色横纹 · 荧光标记',
  'fff9e9 f3e9d1 443320 7c684e e7d9ba 99512b fffdf5 f1e4c8 59432c',
  '2a241d 352e23 f5e8c7 cbb598 514435 e8b077 383025 201c16 f7e6c3'],
 '北极光':['nord','冰川蓝灰 · 极地山线',
  'eaf0f5 dce6ee 253749 50657a c9d9e4 17617b f9fcff 30455d e3f5ff',
  '242e3c 2e394a ebeff7 bacada 435267 94dfeb 313e52 1b2431 e0f3fa'],
 '经典蓝':['blue','亮蓝选中 · 系统列表',
  'ffffff f0f5ff 172745 586983 dce4f5 1764d4 ffffff eaf1ff 172d58',
  '151c2a 1a2438 e1eaff abbad3 2b3a54 6caaff 1c2940 111c31 e5eeff'],
 '黑夜蓝':['night','星轨点缀 · 靛蓝时段',
  'f9faff eaeefd 22234a 5e6287 dce1f5 5145c4 ffffff 212454 f3f0ff',
  '10132b 171b39 e3e4ff a9add8 30355a 9faaff 1c2143 0c0e23 e5e8ff'],
 '白色':['white','素色勾选 · 纯净留白',
  'ffffff ffffff 222222 686868 ececeb 333333 ffffff ffffff 242424',
  '232324 232324 f8f8f8 bbbbbe 3b3b3f e0e0e5 2e2e30 232324 f8f8f8'],
 '灰色':['gray','石墨灰底 · 细线分区',
  'eef0f2 e3e6e8 242c32 525c65 cdd2d6 445766 ffffff dfe3e6 303942',
  '222629 2d3237 e8ebed b4bec6 444a51 acc1d1 30363a 191d20 e3e6ea'],
}

export const palette = (name: string, dark: boolean) => {
  const [look, note, day, night] = Object.hasOwn(themes,name) ? themes[name] : themes['默认']
  const [bg,side,fg,muted,line,accent,surface,nav,navInk] = (dark ? night : day).split(' ').map(c=>'#'+c)
  return {look,note,bg,side,fg,muted,line,accent,surface,nav,navInk}
}
export function foreground(hex: string) {
  const light = [1,3,5].reduce((sum, i, k) => {
    const v = parseInt(hex.slice(i,i+2),16)/255
    return sum + [0.2126,0.7152,0.0722][k]*(v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
  },0)
  return light > .179 ? '#000000' : '#ffffff'
}
export function colors(p: Prefs,dark:boolean) {
  const name=p.look||'默认'
  const t=palette(name,dark)
  const accent=p.accents?.[name]||p.accent||t.accent
  const active: Record<string,string>={sprout:dark?'#a4eac1':'#ccf2cb',nord:dark?'#88d5df':'#abebee',night:'#7977dd',blue:accent}
  const select=active[t.look]
  return {...t, accent,blue:accent,text:t.fg,fog:t.side,glass:t.surface,muter:t.muted,
    soft:'color-mix(in srgb,var(--fg) 4%,var(--bg))',hover:'color-mix(in srgb,var(--fg) 7%,var(--bg))',
    navSelect:select||'color-mix(in srgb,var(--navInk) 8%,var(--nav))',navActive:select?foreground(select):t.navInk,
    buttonInk:foreground(accent),red:dark?'#ff8a84':'#ac292f',green:t.look==='github'?(dark?'#3fb950':'#1a7f37'):dark?'#73d6a4':'#21754d'}
}
type Preview = { theme: Prefs['theme']; look: string; accent: string }
export const useTrial = create<{ preview: Preview | null }>(() => ({ preview: null }))

export function useTheme(){
  const saved = useApp(s => s.prefs)
  const preview = useTrial(s => s.preview)
  useLayoutEffect(()=>{
    const prefs = preview ? { ...saved, ...preview } : saved
    const media=matchMedia('(prefers-color-scheme:dark)')
    const paint=()=>{
      const dark=prefs.theme==='dark'||(prefs.theme==='system'&&media.matches)
      const {look,note:_,...tokens}=colors(prefs,dark)
      const root=document.documentElement
      Object.assign(root.dataset,{look,dark:dark?'yes':'no',density:prefs.density||'标准',reducedMotion:prefs.reducedMotion?'yes':'no'})
      for(const [key,value] of Object.entries(tokens))root.style.setProperty('--'+key,value)
      root.style.colorScheme=dark?'dark':'light'
      document.body.classList.toggle('leftplus',prefs.fabLeft)
    }
    paint()
    media.addEventListener('change',paint)
    return ()=>media.removeEventListener('change',paint)
  },[saved, preview])
}
