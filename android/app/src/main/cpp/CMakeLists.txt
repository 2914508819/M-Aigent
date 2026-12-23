cmake_minimum_required(VERSION 3.22)
project(nodebridge)

# libnode.so is fetched into ../jniLibs/arm64-v8a by
# android/scripts/prepare-native.mjs (pinned + SHA-256 verified).
add_library(node SHARED IMPORTED)
set_target_properties(node PROPERTIES IMPORTED_LOCATION
    ${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libnode.so)

add_library(nodebridge SHARED node_bridge.cpp)
target_link_libraries(nodebridge node log dl)

# libbunwrap.so is a tiny PIE executable (not a library): extracted
# to nativeLibraryDir so Magpie's downloaded plugin Bun can be
# re-exec'd through linker64 despite Android W^X (3.3.4).
add_executable(bunwrap bun_wrap.c)
set_target_properties(bunwrap PROPERTIES OUTPUT_NAME "libbunwrap" SUFFIX ".so")
