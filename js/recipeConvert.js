// 홈 화면 "보내기" 버튼을 눌렀을 때의 전체 흐름.
// SPEC.md 2-3: pending으로 즉시 저장 → Gemini 호출 → 완료/실패 반영, 중복 링크면 안내만 한다.
import { addRecipe, updateRecipe, findRecipeByUrl, getAllRecipes, savePhoto, getPhoto, deletePhoto } from "./db.js";
import { generateRecipeFromSource } from "./recipeAi.js";
import { getGeminiKey } from "./settingsStore.js";

// 생성이 이 시간(ms)보다 오래 "생성 대기 중"이면, 공유·백그라운드 전환 등으로
// 화면이 멈춰서 다시 못 움직이는 것으로 보고 자동으로 "실패"로 바꿔준다.
// (geminiClient.js의 60초 타임아웃 + 1회 재시도를 감안해 넉넉히 3분으로 잡음)
const STALE_PENDING_MS = 3 * 60 * 1000;

function detectPlatform(url) {
  if (/youtube\.com|youtu\.be/i.test(url)) return "youtube";
  if (/instagram\.com/i.test(url)) return "instagram";
  if (/tiktok\.com/i.test(url)) return "tiktok";
  return "web";
}

// "편집" 대화(js/recipeEdit.js)에서 사진 첨부를 Gemini로 보낼 때도 재사용한다.
export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function makeId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// Gemini가 돌려준 레시피 JSON을 DB에 저장할 형태로 다듬는다.
// 재료마다 id를 붙이고, 단계의 ingredientNames를 그 id로 바꿔 연결한다.
// "편집" 대화(js/recipeEdit.js)로 받은 수정본을 저장할 때도 재사용한다.
export function normalizeAiRecipe(ai) {
  const ingredients = ai.ingredients.map((ing) => ({ id: makeId(), ...ing }));
  const nameToId = new Map(ingredients.map((ing) => [ing.name, ing.id]));

  const stepGroups = ai.stepGroups.map((group) => ({
    title: group.title,
    steps: group.steps.map((step) => ({
      text: step.text,
      ingredientIds: (step.ingredientNames || []).map((name) => nameToId.get(name)).filter(Boolean),
      tip: step.tip || "",
      highlights: step.highlights || [],
      timestampSec: step.timestampSec,
    })),
  }));

  return {
    title: ai.title,
    summary: ai.summary,
    timeMinutes: ai.timeMinutes,
    servings: ai.servings,
    tags: ai.tags || [],
    nutrition: ai.nutrition,
    ingredients,
    tools: (ai.tools || []).map((name) => ({ name })),
    stepGroups,
  };
}

// input: { mode: 'link'|'text'|'image', link, caption, captionImageFile, text, imageFile }
// onStatus(text)로 진행 상황을 알려줄 수 있다(선택).
export async function sendToConvert(input, onStatus) {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    throw new Error("설정 화면에서 Gemini API 키를 먼저 저장해 주세요.");
  }

  let source; // Gemini 호출용
  let dbSource; // DB에 저장할 원본 정보(실패·중단 시 "다시 시도"에도 쓴다)
  const photoIdsToCleanupOnSuccess = []; // 성공하면 더 필요 없는 원본 이미지(용량 절약용)

  if (input.mode === "link") {
    const url = input.link.trim();
    const platform = detectPlatform(url);

    const duplicate = await findRecipeByUrl(url);
    if (duplicate) {
      throw new Error(`이미 저장된 레시피예요: ${duplicate.title}`);
    }

    if (platform === "youtube") {
      source = { type: "youtube", url };
      dbSource = { url, platform };
    } else if (platform === "instagram" || platform === "tiktok") {
      const caption = (input.caption || "").trim();
      const captionImage = input.captionImageFile;
      if (!caption && !captionImage) {
        throw new Error("인스타·틱톡은 캡션 텍스트나 캡션 캡처 이미지 중 하나는 있어야 분석할 수 있어요.");
      }
      source = { type: "caption", text: caption };
      dbSource = { url, platform, captionText: caption || undefined };
      if (captionImage) {
        source.base64 = await fileToBase64(captionImage);
        source.mimeType = captionImage.type;
        const photoId = await savePhoto(captionImage);
        dbSource.captionImageId = photoId;
        photoIdsToCleanupOnSuccess.push(photoId);
      }
    } else {
      throw new Error("지원하지 않는 링크예요. 레시피 글을 복사해서 '텍스트' 탭에 붙여넣어 주세요.");
    }
  } else if (input.mode === "text") {
    const text = input.text.trim();
    source = { type: "text", text };
    dbSource = { platform: "text", text };
  } else if (input.mode === "image") {
    const base64 = await fileToBase64(input.imageFile);
    source = { type: "image", base64, mimeType: input.imageFile.type };
    const photoId = await savePhoto(input.imageFile);
    dbSource = { platform: "image", imageId: photoId };
    photoIdsToCleanupOnSuccess.push(photoId);
  } else {
    throw new Error(`알 수 없는 입력 방식이에요: ${input.mode}`);
  }

  const pending = await addRecipe({
    status: "pending",
    source: dbSource,
    title: "레시피 만드는 중...",
    tags: [],
    ingredients: [],
    tools: [],
    stepGroups: [],
  });

  onStatus?.("레시피를 만들고 있어요... 이 앱 안의 다른 탭은 눌러도 괜찮지만, 완료되기 전에 다른 앱으로 넘어가거나 화면을 끄면 멈출 수 있어요.");

  try {
    const ai = await generateRecipeFromSource({ apiKey, source });
    const fields = normalizeAiRecipe(ai);
    const updated = await updateRecipe(pending.id, { status: "done", error: undefined, ...fields });
    for (const photoId of photoIdsToCleanupOnSuccess) {
      await deletePhoto(photoId).catch(() => {});
    }
    return updated;
  } catch (err) {
    await updateRecipe(pending.id, { status: "failed", error: err.message });
    throw err;
  }
}

// DB에 저장된 원본 정보(source)로 Gemini 호출용 source를 다시 만든다.
// "다시 시도"에서 쓰며, 입력 방식(링크·캡션·텍스트·이미지) 전부를 지원한다.
async function buildSourceFromRecord(dbSource) {
  const platform = dbSource?.platform;

  if (platform === "youtube") {
    if (!dbSource.url) throw new Error("원본 링크를 찾을 수 없어요. 홈 화면에서 다시 보내 주세요.");
    return { type: "youtube", url: dbSource.url };
  }

  if (platform === "instagram" || platform === "tiktok") {
    const result = { type: "caption", text: dbSource.captionText || "" };
    if (dbSource.captionImageId) {
      const photo = await getPhoto(dbSource.captionImageId);
      if (photo) {
        result.base64 = await fileToBase64(photo.blob);
        result.mimeType = photo.blob.type || "image/jpeg";
      }
    }
    if (!result.text && !result.base64) {
      throw new Error("다시 시도할 원본(캡션·이미지)이 없어요. 홈 화면에서 다시 보내 주세요.");
    }
    return result;
  }

  if (platform === "text") {
    if (!dbSource.text) throw new Error("다시 시도할 원본 글이 없어요. 홈 화면에서 다시 보내 주세요.");
    return { type: "text", text: dbSource.text };
  }

  if (platform === "image") {
    const photo = dbSource.imageId ? await getPhoto(dbSource.imageId) : null;
    if (!photo) throw new Error("다시 시도할 원본 이미지를 찾을 수 없어요. 홈 화면에서 다시 보내 주세요.");
    const base64 = await fileToBase64(photo.blob);
    return { type: "image", base64, mimeType: photo.blob.type || "image/jpeg" };
  }

  throw new Error("다시 시도할 수 없는 레시피예요. 홈 화면에서 다시 보내 주세요.");
}

// 실패하거나(또는 멈춰서 자동으로 실패 처리된) 레시피를 같은 원본으로 다시 만든다.
export async function retryRecipe(recipe) {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    throw new Error("설정 화면에서 Gemini API 키를 먼저 저장해 주세요.");
  }

  const source = await buildSourceFromRecord(recipe.source);

  try {
    const ai = await generateRecipeFromSource({ apiKey, source });
    const fields = normalizeAiRecipe(ai);
    const updated = await updateRecipe(recipe.id, { status: "done", error: undefined, ...fields });
    if (recipe.source?.captionImageId) await deletePhoto(recipe.source.captionImageId).catch(() => {});
    if (recipe.source?.imageId) await deletePhoto(recipe.source.imageId).catch(() => {});
    return updated;
  } catch (err) {
    await updateRecipe(recipe.id, { status: "failed", error: err.message });
    throw err;
  }
}

// 생성이 너무 오래 "대기 중"이면(공유 후 다른 앱으로 이동 등으로 화면이 멈춘 경우),
// 앱을 다시 열거나 목록 화면을 보고 있을 때 자동으로 "실패"로 바꿔 "다시 시도"가 가능하게 한다.
export async function recoverStalePendingRecipes() {
  const all = await getAllRecipes();
  const now = Date.now();

  for (const recipe of all) {
    if (recipe.status !== "pending") continue;
    const startedAt = new Date(recipe.createdAt).getTime();
    if (Number.isNaN(startedAt) || now - startedAt <= STALE_PENDING_MS) continue;

    await updateRecipe(recipe.id, {
      status: "failed",
      error: "생성 중에 화면을 벗어나거나 앱이 종료돼서 멈춘 것 같아요. '다시 시도'를 눌러 주세요.",
    }).catch(() => {});
  }
}
