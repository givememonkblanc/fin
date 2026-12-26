import { useState } from "react";
import { getLang } from "./i18n";

export function useAction() {
  const [error, setError] = useState("");
  const run = async (action: () => Promise<unknown>) => {
    setError("");
    try {
      await action();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : getLang() === "ko"
            ? "요청에 실패했습니다. 다시 시도해 주세요."
            : "Request failed. Please try again.",
      );
    }
  };
  return { error, run };
}
