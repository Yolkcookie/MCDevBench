#include <mcdk/mod_register.hpp>

#include <algorithm>
#include <fstream>
#include <iostream>
#include <stdexcept>

#include <INCLUDE_MOD.h>
#include <mcdevtool/addon.h>
#include <mcdevtool/env.h>
#include <mcdevtool/utils.h>

namespace mcdk {
    MCDevTool::Addon::PackInfo registerDebugMod(const MCDevTool::RuntimePackRoots& roots) {
        using namespace MCDevTool;

        const auto        manifest = INCLUDE_MOD_RES::resourceMap.at("manifest.json");
        const std::string manifestContent(reinterpret_cast<const char*>(manifest.first), manifest.second);
        Addon::PackInfo   info;
        parseJsonPackInfo(manifestContent, info);

        std::filesystem::path outputDirectory;
        if (info.type == Addon::PackType::BEHAVIOR) {
            outputDirectory = roots.behavior;
        } else if (info.type == Addon::PackType::RESOURCE) {
            outputDirectory = roots.resource;
        } else {
            throw std::runtime_error("调试MOD的PackType类型未知，无法注册。");
        }

        auto uuidWithoutDashes = info.uuid;
        std::erase(uuidWithoutDashes, '-');
        const auto target = outputDirectory / uuidWithoutDashes;
        removeAllNoFollow(target);

        for (const auto& [resourceName, resourceData] : INCLUDE_MOD_RES::resourceMap) {
            const auto resourcePath = target / std::filesystem::u8path(resourceName);
            std::filesystem::create_directories(resourcePath.parent_path());
            std::ofstream output(resourcePath, std::ios::binary);
            output.write(
                reinterpret_cast<const char*>(resourceData.first),
                static_cast<std::streamsize>(resourceData.second)
            );
        }
        info.path = target;
        return info;
    }

    void linkUserConfigModDirs(
        std::vector<UserModDirConfig>&           configs,
        std::vector<MCDevTool::Addon::PackInfo>& linkedPacks,
        const MCDevTool::RuntimePackRoots&       roots,
        bool                                     updateConfigPaths
    ) {
        using namespace MCDevTool;

        for (auto& modConfig : configs) {
            auto packInfos = linkSourceAddonToRuntimePacks(modConfig.getAbsolutePath(), roots);
            for (auto& info : packInfos) {
                const auto displayName =
                    info.name.empty() ? Utils::pathToUtf8(info.srcPath.filename()) : info.name;
                if (info.type == Addon::PackType::BEHAVIOR) {
                    if (modConfig.hotReload && updateConfigPaths) {
                        modConfig.path = info.path;
                    }
                    std::cout << "[MCDK] [Addons] [Behavior] " << displayName << '\n';
                } else if (info.type == Addon::PackType::RESOURCE) {
                    std::cout << "[MCDK] [Addons] [Resource] " << displayName << '\n';
                }
                linkedPacks.push_back(std::move(info));
            }
        }
    }

} // namespace mcdk
