/**
 * The button's looks. They live in its shadow tree, so neither the page's styles nor these reach across.
 *
 * `theme="auto"` is as light or dark as the page is: it goes by the page's own
 * `color-scheme`, never by the visitor's system, which a page that is always
 * light does not follow either. A page that says nothing is light.
 */

const LIGHT = { ink: "#131316", soft: "#55555e", ground: "#fff", raised: "#f4f5f6", line: "#d9dbdf", press: "#131316", "press-ink": "#fff", good: "#0b7a5e", bad: "#b42318" };
const DARK: typeof LIGHT = { ink: "#f4f4f6", soft: "#a5a7b0", ground: "#101114", raised: "#1b1d21", line: "#33363d", press: "#fff", "press-ink": "#131316", good: "#4cd3ab", bad: "#ff8f84" };
const NAMES = Object.keys(LIGHT) as (keyof typeof LIGHT)[];
const colours = (of: (name: keyof typeof LIGHT) => string): string => NAMES.map((name) => `--${name}:${of(name)}`).join(";");

export const STYLE = `
:host{${colours((name) => LIGHT[name])};color-scheme:light;display:inline-block;max-width:100%;color:var(--ink);font:400 14px/1.45 var(--tab-font,system-ui,-apple-system,"Segoe UI",sans-serif);text-align:start}
:host([hidden]){display:none}
:host([theme=dark]){${colours((name) => DARK[name])};color-scheme:dark}
@supports (color:light-dark(#000,#fff)){:host([theme=auto]){${colours((name) => `light-dark(${LIGHT[name]},${DARK[name]})`)};color-scheme:inherit}}
*{box-sizing:border-box;margin:0}
button,a.press{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:9px;min-height:44px;padding:0 18px;border:1px solid rgb(128 128 128/.55);border-radius:var(--tab-radius,10px);background:var(--press);color:var(--press-ink);font-family:inherit;font-size:15px;font-weight:600;line-height:1.2;text-decoration:none;cursor:pointer;touch-action:manipulation}
button:hover,a.press:hover{opacity:.88}
button:focus-visible,a:focus-visible{outline:2px solid var(--good);outline-offset:2px}
button:disabled{opacity:.55;cursor:default}
button.quiet{background:transparent;border-color:var(--line);color:var(--ink);font-weight:500}
button.small{min-height:36px;padding:0 12px;font-size:13px}
svg.mark{width:20px;height:20px;flex:none}
a{color:var(--good)}
.stack{display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px}
.card{width:100%;min-width:min(280px,100%);padding:14px 16px;border:1px solid var(--line);border-radius:var(--tab-radius,10px);background:var(--ground)}
.name{display:flex;align-items:center;gap:8px;font-weight:600}
.dot{width:8px;height:8px;border-radius:50%;background:var(--good);flex:none}
.dot.off{background:var(--bad)}
.soft{color:var(--soft);font-size:13px;overflow-wrap:anywhere;text-wrap:pretty}
.bad{color:var(--bad)}
dialog{margin:auto;width:min(380px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;padding:22px;border:1px solid var(--line);border-radius:16px;background:var(--ground);color:var(--ink);text-align:center}
dialog::backdrop{background:rgb(0 0 0/.55)}
dialog h2{font-size:18px;line-height:1.3}
dialog .stack{align-items:stretch;gap:14px}
dialog p{text-wrap:balance}
.qr{width:200px;max-width:100%;margin:0 auto;padding:0;border-radius:10px;background:#fff;color:#000;overflow:hidden}
.qr svg{display:block;width:100%;height:auto}
.code{padding:10px;border-radius:10px;background:var(--raised);font:600 24px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.06em;user-select:all}
.news{min-height:1.45em;font-weight:500}
@media (max-width:520px){.qr{display:none}}
@media (prefers-reduced-motion:no-preference){.busy::after{content:"";display:inline-block;width:1.2em;text-align:start;animation:dots 1.4s steps(4,end) infinite}@keyframes dots{0%{content:""}25%{content:"."}50%{content:".."}75%{content:"..."}}}
`;
