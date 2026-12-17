// 网页版（whiteverse.com 部署）没有本地文件系统访问权，作品一律存在默认目录。
export function isWebDeployment(): boolean {
  return typeof __PAGEKIN_WEB__ !== 'undefined' && __PAGEKIN_WEB__
}
