/**
 * Calls to the Rust side. Same as the `invoke` of Tauri, except that an error comes back in the language of the
 * interface: the backend writes its messages in English, and they are translated here, in one place.
 */
import { invoke as call, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";

import { tr } from "./i18n";

export async function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await call<T>(command, args, options);
  } catch (error) {
    // Either a plain message, or an object that carries one beside its kind (see ConnectError in main.ts).
    if (typeof error === "string") throw tr(error);
    if (error !== null && typeof error === "object" && "message" in error && typeof error.message === "string") {
      throw { ...error, message: tr(error.message) };
    }
    throw error;
  }
}
