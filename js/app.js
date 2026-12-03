// 앱 시작점. 하단 탭바 라우터를 켜고, 서비스워커를 등록한다.
import { startRouter } from "./router.js";
import { recoverStalePendingRecipes } from "./recipeConvert.js";

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./service-worker.js");
  }
}

startRouter();
registerServiceWorker();
// 공유받은 뒤 다른 앱으로 넘어가는 등으로 생성이 멈춰 있던 레시피를 앱을 열 때마다 정리한다.
recoverStalePendingRecipes();
