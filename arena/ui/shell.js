/* 顶栏在游戏之外，参赛程序无法访问办赛表单和计时接口。 */
(() => {
  const $ = id => document.getElementById(id);
  const play = $('play');
  const online = !!play;
  const panel = $('deskPanel');
  if (online) {
    play.src = '/play' + location.search;
    $('renew').hidden = false;
    $('renew').onclick = () => {
      if (confirm('重新读取封存名单和规则会结束当前调试局。继续吗？')) play.src = play.src;
    };
    play.onload = () => { if (play.hidden) pause(); };
  }
  function pause() {
    if (online) play.contentWindow.postMessage('pause-game', '*');
    else if (window.Xiangqi?.G.running) window.XiangqiApp.togglePause();
  }
  function switchView() {
    const desk = location.hash === '#desk';
    $('gameTab').setAttribute('aria-current', String(!desk));
    $('deskTab').setAttribute('aria-current', String(desk));
    (play || $('app')).hidden = desk;
    panel.hidden = !desk;
    if (online) $('renew').hidden = desk;
    if (desk) pause();
    else if (online) play.focus();
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', switchView);
  window.addEventListener('DOMContentLoaded', switchView);
})();
