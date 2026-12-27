pluginManagement {
    // NOTE: Remove this override once GitHub's CodeQL extractor supports Kotlin 2.5.
    if (System.getenv("CODEQL_ACTION_INIT_HAS_RUN") == "true") {
        resolutionStrategy.eachPlugin {
            if (requested.id.id == "org.jetbrains.kotlin.plugin.compose") {
                useVersion("2.4.21")
            }
        }
    }

    repositories {
        google()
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

rootProject.name = "WuWaMapCompanion"
include(":app")
