/** 对含空白的命令行参数加双引号（POSIX argv 与 win32 shell 整串执行共用）。 */
export const quoteCommandArg = (p) => (/\s/.test(p) ? `"${p}"` : p);
