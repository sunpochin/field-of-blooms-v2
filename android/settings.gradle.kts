// 檔案用途：定義 Android 多模組專案（:core 與 :app）的倉庫來源與模組清單。
// 所在層：android/ 根設定；由 Gradle 初始化階段讀取。
// 主要關聯：android/build.gradle.kts、android/core/build.gradle.kts、android/app/build.gradle.kts。

pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "FieldOfBloomsCall"
include(":core", ":app")
