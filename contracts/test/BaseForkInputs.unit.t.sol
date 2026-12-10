// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BaseForkInputs, IUniFactory, ISlipstreamFactory, IPoolKey} from "./BaseFork.t.sol";
import {IFlashSwapPool} from "../src/FlashArb.sol";

contract BaseForkInputsOfflineUnitTest is BaseForkInputs {
    // Peer registry shape fixture. Addresses and keys come from the captured
    // evidence. Mock calls below test validation only.
    string private constant REGISTRY = '{"schemaVersion":1,"chainId":8453,'
        '"tokens":{"WETH":{"address":"0x4200000000000000000000000000000000000006","decimals":18},'
        '"USDC":{"address":"0x833589fcd6edb6e08f4c7c32d4f71b54bda02913","decimals":6},'
        '"cbBTC":{"address":"0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf","decimals":8}},'
        '"morpho":{"address":"0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb","wethFlashLoanFeeBps":0},'
        '"venues":{"uniswapV3":{"factory":{"address":"0x33128a8fc17869897dce68ed026d694621f6fdfd"}},'
        '"slipstream":{"factory":{"address":"0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a"}}},'
        '"pools":[{"address":"0x6c561b446416e1a00e8e93e221854d6ea4171372","venue":"uniswapV3",'
        '"token0":"0x4200000000000000000000000000000000000006",'
        '"token1":"0x833589fcd6edb6e08f4c7c32d4f71b54bda02913","fee":3000},'
        '{"address":"0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59","venue":"slipstream",'
        '"token0":"0x4200000000000000000000000000000000000006",'
        '"token1":"0x833589fcd6edb6e08f4c7c32d4f71b54bda02913","tickSpacing":100}]}';

    function testValidatesForkInputsAndDecodesCapturedRegistryKeys() external {
        Inputs memory inputs = _capturedInputs();
        _validateInputs(inputs);
        (Pool memory uni, Pool memory slip, address intermediate) = _loadRoute(REGISTRY, inputs);
        assertEq(intermediate, USDC);

        string memory uniEvidence = vm.readFile("evidence/uniswap-v3.json");
        assertEq(uni.pool, vm.parseJsonAddress(uniEvidence, ".pools[0].address"));
        assertEq(uni.factory, vm.parseJsonAddress(uniEvidence, ".entries[0].address"));
        assertEq(uni.fee, vm.parseJsonUint(uniEvidence, ".pools[0].fee"));
        assertTrue(uni.uni);

        string memory slipEvidence = vm.readFile("evidence/slipstream.json");
        assertEq(slip.pool, vm.parseJsonAddress(slipEvidence, ".pools[0].address"));
        assertEq(slip.factory, vm.parseJsonAddress(slipEvidence, ".pools[0].factory"));
        assertEq(slip.tickSpacing, vm.parseJsonInt(slipEvidence, ".pools[0].tickSpacing"));
        assertFalse(slip.uni);

        string memory morphoEvidence = vm.readFile("evidence/morpho.json");
        assertEq(MORPHO, vm.parseJsonAddress(morphoEvidence, ".entries[0].address"));
        assertEq(vm.parseJsonUint(morphoEvidence, ".entries[0].flashFeeBps"), 0);

        _mockBaseKeys(uni, slip);
        _verifyPool(uni);
        _verifyPool(slip);
    }

    function testRejectsWrongFactoryLookupEvenWithMatchingPoolMetadata() external {
        (Pool memory uni, Pool memory slip,) = _loadRoute(REGISTRY, _capturedInputs());
        _mockBaseKeys(uni, slip);
        vm.mockCall(
            slip.factory,
            abi.encodeCall(ISlipstreamFactory.getPool, (slip.token0, slip.token1, slip.tickSpacing)),
            abi.encode(uni.pool)
        );
        vm.expectRevert(bytes("wrong Slipstream pool lookup"));
        this.verifyPool(slip);
    }

    function testRejectsFinalMinimumBelowPrincipalBeforeFork() external {
        Inputs memory inputs = _capturedInputs();
        inputs.minFinal = inputs.amount - 1;
        vm.expectRevert(bytes("invalid fork amounts"));
        this.validateInputs(inputs);
    }

    function verifyPool(Pool memory pool) external view {
        _verifyPool(pool);
    }

    function validateInputs(Inputs memory inputs) external pure {
        _validateInputs(inputs);
    }

    function _capturedInputs() private view returns (Inputs memory p) {
        string memory uni = vm.readFile("evidence/uniswap-v3.json");
        string memory slip = vm.readFile("evidence/slipstream.json");
        p.number = vm.parseJsonUint(uni, ".block.number");
        p.hash = vm.parseJsonBytes32(uni, ".block.hash");
        p.first = vm.parseJsonAddress(uni, ".pools[0].address");
        p.second = vm.parseJsonAddress(slip, ".pools[0].address");
        p.amount = 0.1 ether;
        p.minFirst = 1; // Synthetic permissive bound in USDC base units.
        p.minFinal = p.amount;
    }

    function _mockBaseKeys(Pool memory uni, Pool memory slip) private {
        _mockPoolMetadata(uni);
        _mockPoolMetadata(slip);
        vm.mockCall(uni.pool, abi.encodeCall(IPoolKey.fee, ()), abi.encode(uni.fee));
        vm.mockCall(slip.pool, abi.encodeCall(IPoolKey.tickSpacing, ()), abi.encode(slip.tickSpacing));
        vm.mockCall(
            uni.factory, abi.encodeCall(IUniFactory.getPool, (uni.token0, uni.token1, uni.fee)), abi.encode(uni.pool)
        );
        vm.mockCall(
            slip.factory,
            abi.encodeCall(ISlipstreamFactory.getPool, (slip.token0, slip.token1, slip.tickSpacing)),
            abi.encode(slip.pool)
        );
    }

    function _mockPoolMetadata(Pool memory pool) private {
        vm.etch(pool.pool, hex"00");
        vm.etch(pool.factory, hex"00");
        vm.mockCall(pool.pool, abi.encodeCall(IPoolKey.factory, ()), abi.encode(pool.factory));
        vm.mockCall(pool.pool, abi.encodeCall(IFlashSwapPool.token0, ()), abi.encode(pool.token0));
        vm.mockCall(pool.pool, abi.encodeCall(IFlashSwapPool.token1, ()), abi.encode(pool.token1));
    }
}
