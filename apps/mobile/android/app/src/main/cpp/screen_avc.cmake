# Cisco OpenH264 v2.7.0, 1bca62311e447fd9c39fc93de2c4b96cd5ce971c.
# Only codec/api, common, processing and encoder are built. No decoder or CLI.
set(AVC_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/openh264")
file(GLOB_RECURSE AVC_CXX
  "${AVC_DIR}/common/src/*.cpp"
  "${AVC_DIR}/processing/src/*.cpp"
  "${AVC_DIR}/encoder/core/src/*.cpp"
  "${AVC_DIR}/encoder/plus/src/*.cpp")
add_library(cove_screen_avc SHARED cove_screen_avc.cpp ${AVC_CXX})
target_compile_features(cove_screen_avc PRIVATE cxx_std_17)
target_compile_options(cove_screen_avc PRIVATE
  $<$<COMPILE_LANGUAGE:CXX>:-O3;-fvisibility=hidden;-fvisibility-inlines-hidden;-Wno-deprecated-declarations;-Wno-unused-parameter>)
target_compile_definitions(cove_screen_avc PRIVATE NDEBUG)
target_include_directories(cove_screen_avc PRIVATE
  ${AVC_DIR}/api/wels ${AVC_DIR}/common/inc
  ${AVC_DIR}/encoder/core/inc ${AVC_DIR}/encoder/plus/inc
  ${AVC_DIR}/processing/interface ${AVC_DIR}/processing/src/common
  ${AVC_DIR}/processing/src/adaptivequantization ${AVC_DIR}/processing/src/downsample
  ${AVC_DIR}/processing/src/scrolldetection ${AVC_DIR}/processing/src/vaacalc)
target_link_libraries(cove_screen_avc ${log-lib})
target_link_options(cove_screen_avc PRIVATE -Wl,-z,max-page-size=16384)

if(ANDROID_ABI STREQUAL "arm64-v8a")
  enable_language(ASM)
  file(GLOB_RECURSE AVC_NEON "${AVC_DIR}/*.S")
  list(FILTER AVC_NEON EXCLUDE REGEX "arm_arch64_common_macro\\.S$")
  target_sources(cove_screen_avc PRIVATE ${AVC_NEON})
  target_include_directories(cove_screen_avc PRIVATE ${AVC_DIR}/common/arm64)
  target_compile_definitions(cove_screen_avc PRIVATE HAVE_NEON_AARCH64)
elseif(ANDROID_ABI STREQUAL "x86_64")
  find_program(AVC_NASM nasm NO_CMAKE_FIND_ROOT_PATH)
  if(AVC_NASM)
    file(GLOB_RECURSE AVC_ASM "${AVC_DIR}/*.asm")
    list(FILTER AVC_ASM EXCLUDE REGEX "asm_inc\\.asm$")
    foreach(src IN LISTS AVC_ASM)
      file(RELATIVE_PATH rel "${AVC_DIR}" "${src}")
      string(REPLACE "/" "_" obj "${rel}")
      set(obj "${CMAKE_CURRENT_BINARY_DIR}/${obj}.o")
      add_custom_command(OUTPUT "${obj}"
        COMMAND "${AVC_NASM}" -f elf64 -DUNIX64 -DHAVE_AVX2 "-I${AVC_DIR}/common/x86/" "${src}" -o "${obj}"
        DEPENDS "${src}" "${AVC_DIR}/common/x86/asm_inc.asm" VERBATIM)
      target_sources(cove_screen_avc PRIVATE "${obj}")
    endforeach()
    target_compile_definitions(cove_screen_avc PRIVATE X86_ASM HAVE_AVX2)
  endif()
endif()
