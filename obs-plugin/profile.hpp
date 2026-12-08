#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <shlobj.h>
#include <QString>
#include <QDir>

inline QString rewardProfilePath() {
    // Both products use the same backend descriptor, independent of who started it.
    PWSTR roaming = nullptr;
    const auto result = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, nullptr, &roaming);
    const auto path = SUCCEEDED(result) && roaming ? QString::fromWCharArray(roaming) : QString{};
    CoTaskMemFree(roaming);
    return path.isEmpty() ? QString{} : QDir(path).filePath("FermionaPlay/RewardDesk");
}
