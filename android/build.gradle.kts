// 檔案用途：集中宣告 Android Gradle Plugin、Kotlin、Compose 與 Google Services 版本（不直接套用）。
// 所在層：android/ 根建置腳本；供子模組統一引用插件版本避免衝突。
// 主要關聯：android/core/build.gradle.kts、android/app/build.gradle.kts。

plugins {
    id("com.android.application") version "8.7.3" apply false
    id("com.android.library") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21" apply false
    id("com.google.gms.google-services") version "4.4.2" apply false
}
