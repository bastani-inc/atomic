import { googleImagesApi } from "../api/google-images.lazy.ts";
import { sharedApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../models.ts";
import type { ImageModel } from "../types.ts";
import { GOOGLE_IMAGES_IMAGE_MODELS } from "./google-images.models.ts";

export function googleImagesProvider(): Provider {
	return createProvider({
		id: "google-images",
		name: "Gemini Images",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		auth: { apiKey: sharedApiKeyAuth("Gemini API key", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], ["google"]) },
		models: Object.values<ImageModel<"google-images">>(GOOGLE_IMAGES_IMAGE_MODELS),
		images: { "google-images": googleImagesApi() },
	});
}
