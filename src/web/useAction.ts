import { useState } from "react";

export function useAction() {
  const [error, setError] = useState("");
  const run = async (action: () => Promise<unknown>) => {
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "요청에 실패했습니다. 다시 시도해 주세요.");
    }
  };
  return { error, run };
}
