export const activate = (context) => ({
  renderOutputItem(item, element) {
    const { numbers } = item.json();
    for (const n of numbers) {
      const bar = document.createElement('button');
      bar.textContent = String(n);
      bar.style.cssText = `display:block;height:24px;width:${n * 20}px;margin:2px 0;border:0;border-radius:4px;background:var(--vscode-button-background,#07f);color:var(--vscode-button-foreground,#fff)`;
      bar.onclick = () => context.postMessage({ pressed: n });
      element.append(bar);
    }
    context.onDidReceiveMessage(({ heard }) => {
      for (const bar of element.children) if (bar.textContent === String(heard)) bar.textContent = `${heard} heard`;
    });
  },
});
