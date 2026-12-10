// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {FlashArb, IFlashToken, IFlashSwapPool} from "../src/FlashArb.sol";

interface IUniFactory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface ISlipstreamFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

interface IPoolKey {
    function factory() external view returns (address);
    function fee() external view returns (uint24);
    function tickSpacing() external view returns (int24);
}

interface ITokenDecimals {
    function decimals() external view returns (uint8);
}

abstract contract BaseForkInputs is Test {
    uint256 internal constant BASE = 8453;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address internal constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    address internal constant UNI_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address internal constant INITIAL_SLIPSTREAM = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
    address internal constant GAUGE_CAPS_SLIPSTREAM = 0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a;
    address internal constant GAUGES_V3_SLIPSTREAM = 0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef;

    struct Inputs {
        uint256 number;
        bytes32 hash;
        address first;
        address second;
        uint256 amount;
        uint256 minFirst;
        uint256 minFinal;
    }

    struct Pool {
        address pool;
        address token0;
        address token1;
        address factory;
        uint24 fee;
        int24 tickSpacing;
        bool uni;
    }

    function _readInputs() internal view returns (Inputs memory p) {
        p.number = vm.envUint("FLASHSCAN_FORK_BLOCK_NUMBER");
        p.hash = vm.envBytes32("FLASHSCAN_FORK_BLOCK_HASH");
        p.first = vm.envAddress("FLASHSCAN_FORK_FIRST_POOL");
        p.second = vm.envAddress("FLASHSCAN_FORK_SECOND_POOL");
        p.amount = vm.envUint("FLASHSCAN_FORK_AMOUNT_WEI");
        p.minFirst = vm.envUint("FLASHSCAN_FORK_MIN_FIRST_OUT");
        p.minFinal = vm.envUint("FLASHSCAN_FORK_MIN_FINAL_OUT");
        _validateInputs(p);
    }

    function _validateInputs(Inputs memory p) internal pure {
        require(p.number != 0 && p.hash != bytes32(0), "invalid block pin");
        require(p.first != address(0) && p.second != address(0) && p.first != p.second, "invalid route");
        require(
            p.amount != 0 && p.amount <= uint256(type(int256).max) && p.minFirst != 0 && p.minFinal >= p.amount,
            "invalid fork amounts"
        );
    }

    function _loadRoute(string memory registry, Inputs memory p)
        internal
        view
        returns (Pool memory first, Pool memory second, address intermediate)
    {
        require(vm.parseJsonUint(registry, ".schemaVersion") == 1, "wrong registry schema");
        require(vm.parseJsonUint(registry, ".chainId") == BASE, "wrong registry chain");
        require(vm.parseJsonAddress(registry, ".morpho.address") == MORPHO, "wrong Morpho");
        require(vm.parseJsonUint(registry, ".morpho.wethFlashLoanFeeBps") == 0, "unsupported flash loan fee");
        _checkRegistryToken(registry, ".tokens.WETH", WETH, 18);
        _checkRegistryToken(registry, ".tokens.USDC", USDC, 6);
        _checkRegistryToken(registry, ".tokens.cbBTC", CBBTC, 8);

        for (uint256 i; i <= 20; ++i) {
            string memory path = string.concat(".pools[", vm.toString(i), "]");
            string memory addressPath = string.concat(path, ".address");
            if (!vm.keyExistsJson(registry, addressPath)) break;
            require(i < 20, "too many registry pools");
            address pool = vm.parseJsonAddress(registry, addressPath);
            if (pool == p.first) {
                require(first.pool == address(0), "duplicate first pool");
                first = _readPool(registry, path, pool);
            }
            if (pool == p.second) {
                require(second.pool == address(0), "duplicate second pool");
                second = _readPool(registry, path, pool);
            }
        }

        require(first.pool == p.first && second.pool == p.second, "route absent from registry");
        intermediate = first.token0 == WETH ? first.token1 : first.token0;
        require(intermediate == USDC || intermediate == CBBTC, "unsupported intermediate");
        _checkPair(first, intermediate);
        _checkPair(second, intermediate);
    }

    function _checkRegistryToken(string memory registry, string memory path, address token, uint256 decimals)
        private
        pure
    {
        require(vm.parseJsonAddress(registry, string.concat(path, ".address")) == token, "wrong registry token");
        require(vm.parseJsonUint(registry, string.concat(path, ".decimals")) == decimals, "wrong registry decimals");
    }

    function _readPool(string memory registry, string memory path, address pool) private pure returns (Pool memory r) {
        r.pool = pool;
        r.token0 = vm.parseJsonAddress(registry, string.concat(path, ".token0"));
        r.token1 = vm.parseJsonAddress(registry, string.concat(path, ".token1"));
        bytes32 venue = keccak256(bytes(vm.parseJsonString(registry, string.concat(path, ".venue"))));
        if (venue == keccak256("uniswapV3")) {
            r.uni = true;
            r.factory = vm.parseJsonAddress(registry, ".venues.uniswapV3.factory.address");
            require(r.factory == UNI_FACTORY, "unknown Uni factory");
            uint256 fee = vm.parseJsonUint(registry, string.concat(path, ".fee"));
            require(fee < 1_000_000, "invalid Uni fee");
            r.fee = uint24(fee);
        } else {
            require(venue == keccak256("slipstream"), "unknown pool venue");
            r.factory = vm.parseJsonAddress(registry, ".venues.slipstream.factory.address");
            require(
                r.factory == INITIAL_SLIPSTREAM || r.factory == GAUGE_CAPS_SLIPSTREAM
                    || r.factory == GAUGES_V3_SLIPSTREAM,
                "unknown Slipstream factory"
            );
            int256 spacing = vm.parseJsonInt(registry, string.concat(path, ".tickSpacing"));
            require(spacing > 0 && spacing <= type(int24).max, "invalid Slipstream spacing");
            r.tickSpacing = int24(spacing);
        }
    }

    function _checkPair(Pool memory r, address intermediate) private pure {
        require(
            (r.token0 == WETH && r.token1 == intermediate) || (r.token1 == WETH && r.token0 == intermediate),
            "pool token pair mismatch"
        );
    }

    function _verifyPool(Pool memory r) internal view {
        require(r.pool.code.length != 0 && r.factory.code.length != 0, "pool or factory has no code");
        require(IPoolKey(r.pool).factory() == r.factory, "wrong onchain factory");
        require(
            IFlashSwapPool(r.pool).token0() == r.token0 && IFlashSwapPool(r.pool).token1() == r.token1,
            "wrong onchain pool tokens"
        );
        if (r.uni) {
            require(IPoolKey(r.pool).fee() == r.fee, "wrong onchain Uni fee");
            require(IUniFactory(r.factory).getPool(r.token0, r.token1, r.fee) == r.pool, "wrong Uni pool lookup");
        } else {
            require(IPoolKey(r.pool).tickSpacing() == r.tickSpacing, "wrong onchain Slipstream spacing");
            require(
                ISlipstreamFactory(r.factory).getPool(r.token0, r.token1, r.tickSpacing) == r.pool,
                "wrong Slipstream pool lookup"
            );
        }
    }
}

contract BaseForkTest is BaseForkInputs {
    function testPinnedFlashLoanRoundTrip() external {
        if (vm.envOr("FLASHSCAN_FORK", uint256(0)) != 1) {
            vm.skip(true, "set FLASHSCAN_FORK=1 for the Base archive fork");
            return;
        }

        Inputs memory p = _readInputs();
        string memory registry = vm.readFile(vm.envString("FLASHSCAN_FORK_REGISTRY_PATH"));
        (Pool memory first, Pool memory second, address intermediate) = _loadRoute(registry, p);

        string memory rpc = vm.envString("BASE_RPC_URL");
        bytes32 header = _verifyHeader(rpc, p);
        vm.createSelectFork(rpc, p.number);
        require(block.chainid == BASE && vm.getBlockNumber() == p.number, "wrong local fork chain or height");
        require(_canonicalHeader(rpc, p.number) == header, "fork header changed");

        _verifyPool(first);
        _verifyPool(second);
        require(ITokenDecimals(WETH).decimals() == 18, "wrong onchain WETH decimals");
        require(ITokenDecimals(intermediate).decimals() == (intermediate == USDC ? 6 : 8), "wrong onchain decimals");

        string memory result = _roundTrip(p, intermediate);
        require(_canonicalHeader(rpc, p.number) == header, "fork header changed");
        console2.log(result);
    }

    function _verifyHeader(string memory rpc, Inputs memory p) private returns (bytes32 canonical) {
        // Fresh RPC headers at the fork source attest the current block. The EVM
        // BLOCKHASH opcode cannot read the current block and vm.rpc ABI-encodes
        // the response. Compare the complete response by hash and by height.
        string memory params = string.concat('["', vm.toString(p.hash), '",false]');
        bytes memory byHash = vm.rpc(rpc, "eth_getBlockByHash", params);
        require(byHash.length > 32, "pinned RPC block unavailable");
        canonical = _canonicalHeader(rpc, p.number);
        require(keccak256(byHash) == canonical, "wrong RPC block hash");
    }

    function _canonicalHeader(string memory rpc, uint256 number) private returns (bytes32) {
        string memory params = string.concat('["', _quantity(number), '",false]');
        bytes memory header = vm.rpc(rpc, "eth_getBlockByNumber", params);
        require(header.length > 32, "canonical RPC block unavailable");
        return keccak256(header);
    }

    function _roundTrip(Inputs memory p, address intermediate) private returns (string memory) {
        FlashArb arb = new FlashArb(MORPHO, WETH, intermediate, p.first, p.second);
        IFlashToken weth = IFlashToken(WETH);
        uint256 initial = weth.balanceOf(address(arb));
        uint256 lenderBefore = weth.balanceOf(MORPHO);
        require(initial == 0 && IFlashToken(intermediate).balanceOf(address(arb)) == 0, "borrower already funded");
        require(lenderBefore >= p.amount, "insufficient lender WETH");

        string memory prefix = _resultPrefix(p, initial);
        try arb.execute(p.amount, p.first, p.second, p.minFirst, p.minFinal) returns (uint256 afterRepay) {
            require(weth.balanceOf(MORPHO) == lenderBefore, "Morpho principal not restored");
            require(weth.balanceOf(address(arb)) == afterRepay, "wrong post-repayment balance");
            require(IFlashToken(intermediate).balanceOf(address(arb)) == 0, "intermediate left over");
            return string.concat(
                prefix,
                ',"status":"repaid","afterRepayWethWei":"',
                vm.toString(afterRepay),
                '","deltaWethWei":"',
                _delta(initial, afterRepay),
                '","gasUsed":null,"gasSource":null,"error":null}'
            );
        } catch (bytes memory revertData) {
            return string.concat(
                prefix,
                ',"status":"reverted","afterRepayWethWei":null,"deltaWethWei":null,',
                '"gasUsed":null,"gasSource":null,"error":"execute reverted: ',
                vm.toString(revertData),
                '"}'
            );
        }
    }

    function _resultPrefix(Inputs memory p, uint256 initial) private pure returns (string memory) {
        return string.concat(
            'FLASHSCAN_FORK_RESULT {"schemaVersion":1,"chainId":8453,"blockNumber":"',
            vm.toString(p.number),
            '","blockHash":"',
            vm.toString(p.hash),
            '","firstPool":"',
            vm.toLowercase(vm.toString(p.first)),
            '","secondPool":"',
            vm.toLowercase(vm.toString(p.second)),
            '","amountInWei":"',
            vm.toString(p.amount),
            '","initialWethWei":"',
            vm.toString(initial),
            '"'
        );
    }

    function _delta(uint256 initial, uint256 afterRepay) private pure returns (string memory) {
        if (afterRepay >= initial) return vm.toString(afterRepay - initial);
        return string.concat("-", vm.toString(initial - afterRepay));
    }

    function _quantity(uint256 value) private pure returns (string memory) {
        bytes memory word = bytes(vm.toString(bytes32(value)));
        uint256 first = 2;
        while (first < word.length - 1 && word[first] == "0") ++first;
        bytes memory result = new bytes(word.length - first + 2);
        result[0] = "0";
        result[1] = "x";
        for (uint256 i = first; i < word.length; ++i) {
            result[i - first + 2] = word[i];
        }
        return string(result);
    }
}
