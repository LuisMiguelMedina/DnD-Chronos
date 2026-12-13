declare module "qrcode" {
  export function toFile(
    path: string,
    text: string,
    options?: { width?: number; margin?: number },
  ): Promise<void>;
}

declare module "qrcode-terminal" {
  export function generate(
    text: string,
    options?: { small?: boolean },
    cb?: (qr: string) => void,
  ): void;
}