// レンダラー（React）のスキャフォールド。
import React from "react";

export function App(): React.JSX.Element {
  return React.createElement(
    "div",
    null,
    React.createElement("h1", null, "pi-kvm"),
    React.createElement("p", null, "映像と入力の表示エリア（未実装）"),
  );
}
