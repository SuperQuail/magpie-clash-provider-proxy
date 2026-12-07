(async () => {
  const status = document.querySelector('#status');
  try {
    await magpie.ready;
    const options = await magpie.options.get();
    const port = Number.isInteger(options?.port) && options.port > 0 && options.port <= 65535 ?
      options.port : 17890;
    location.replace(magpie.service || 'http://127.0.0.1:' + port + '/');
  } catch {
    status.textContent = '无法启动节点面板。请在 Magpie 中关闭再启用此插件。';
  }
})();
