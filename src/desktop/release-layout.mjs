export const desktopReleaseProtocol = 2;
export const desktopReleaseEntrypoint = 'src/server/workbench.mjs';

const originalFile = /^(?:package(?:-lock)?\.json|Desktop\.(?:cmd|ps1)|[a-z0-9-]+\.mjs|public\/[a-z0-9-]+\.(?:js|css|html)|tools\/(?:(?:tectonic|typst)(?:\.exe)?|typst-LICENSE))$/;
const structuredFile = /^(?:Hosted\.(?:cmd|ps1)|src\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.mjs)$/;

export function desktopReleasePath(path, protocol) {
  return originalFile.test(path) || (protocol === desktopReleaseProtocol && structuredFile.test(path));
}
